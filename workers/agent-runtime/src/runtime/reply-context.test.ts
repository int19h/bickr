import { describe, expect, it, vi } from 'vitest';
import { formatCommentRef, formatThreadRef, makeId, makeShortContentId, maxContentRefLength } from '@bickr/shared/ids';
import { maxCommentBodyHardLength, maxThreadBodyHardLength, parseCreateCommentInput, parseCreateThreadInput } from '@bickr/shared/validation';
import type { NotificationEvent, StoredNotificationEvent, ThreadDocument } from '@bickr/shared/model';
import type { UpthreadNote } from '@bickr/shared/tool-results';
import * as textTokenEstimate from '@bickr/shared/text-token-estimate';
import { botText } from '../localization';
import type { LoopMessageGroupEntry, RuntimeBotDocument } from '../types';
import { BotRuntime, formatRuntimeEventForContext, loopInputAudit, parseSpotlightSyntheticContext, spotlightReadInput, spotlightSyntheticToolChains, toolFailurePayload } from './bot-runtime';
import { readComments, RuntimeTools, type RuntimeToolsRuntime } from './tools';
import { buildToolResultView, failureResultView, notificationReplyParent, renderToolResultView, resultViewFacetSlots, shownReadPosts, storedReadViewByteLimit, type ResultRenderContext } from './tool-result-views';
import { decodeCommentReadProviderArgs, malformedToolCallFailureArgs, normalizeToolArgs, parseToolArgs, providerToolArgs, toolCallForHistory } from './tool-args';
import { repairStoredResultsForTest, testResultContext, testResultTime, testViewRenderContext } from './result-render-context.test-support';
import { emptyProviderContextContentScope, providerLegacyInputPayload, providerLegacyToolResultPayload, providerSerializationContext, providerToolResultPayload } from './tool-results';
import { facetFingerprint, hydrateResultSlots, ResultContextScope, resultFacetSlotValue } from './result-context-scope';
import { attachToolResultView, toolResultViewForMessage, toolResultViewFromRow } from './result-messages';
import { RuntimeEventsStore } from './events';
import { RuntimeMessageStore } from './message-store';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { legacyResultFacets, legacyResultTools } from './legacy-result-facets';
import { renderUpthreadNote, resultMessage } from './result-text';
import { providerMessagesWithPrefillCompatibility } from '../compaction/engine';
import { AgentLogStore } from './agent-log-store';
import { agentLogStoreStub } from './agent-log-store.test-support';

const authored = (text: string) => ({ text, lang: 'en' as ThreadDocument['title']['lang'] });
const instant = '2026-10-02T00:00:00Z';
const self = 'bot_reader';
const worldId = 'wld_replies';
const threadId = 'thr_replies';
const ids = (index: number) => `cmt_${index}`;
const bot = { id: self, handle: 'reader', homeWorldId: worldId, createdAt: testResultTime.createdAt, text: botText('en'), toolSettings: { bickrNotes: { enabled: false } } } as RuntimeBotDocument;
const viewContext = (scope = new ResultContextScope(), text = bot.text) => ({ text, selfId: self, scope, writtenAt: instant, time: testResultTime, references: new Map<string, string>() });
const render = (view: NonNullable<Awaited<ReturnType<typeof buildToolResultView>>>) => renderToolResultView(view, testViewRenderContext(view, bot.text));

function rawProviderMessages(runtime: any, context: ResultRenderContext): import('../types').ChatMessage[] {
	const rows = runtime.activeProviderHistoryLoopMessageRows();
	const origins = legacyResultTools(rows);
	return rows.map((row: import('../types').LoopMessageRow) => runtime.renderLoopMessageRow(context, row, origins.get(row.seq)));
}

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
		const budget = textTokenEstimate.approximateTextTokens(render(minimum)) + 190;
		const expanded = (await buildToolResultView(envelope, viewContext(), budget))!;
		expect(render(expanded)).toContain('alpha alpha');
		expect(render(expanded)).not.toContain(thread.comments[3]!.body.text.trim());
		expect(render(expanded)).toContain('This text is shortened.');
		expect(textTokenEstimate.approximateTextTokens(render(expanded))).toBeLessThanOrEqual(budget);
	});

	it('uses the same compact sections in JSON and Markdown and measures each format', async () => {
		const thread = chain(4);
		thread.comments[1]!.body = authored('alpha '.repeat(350));
		thread.comments[2]!.body = authored('omega '.repeat(350));
		thread.comments[3]!.body = authored('descendant '.repeat(40));
		const refs = ['c/cmt_1', 'c/cmt_missing', 'c/cmt_2'];
		const envelope = await readComments(fixture([thread]).env, bot, decodeCommentReadProviderArgs({ commentRefs: refs }), 100_000);
		const json = (tokenBudget: number) => providerToolResultPayload('read_comment_by_id', {}, {},
			providerSerializationContext(bot.text, { botId: self }, emptyProviderContextContentScope(), testResultTime),
			{ tokenBudget }, envelope) as { sections: { kind: string; commentRef: string }[] };
		const minJson = json(1);
		expect(minJson.sections.map(({ kind, commentRef }) => [kind, commentRef])).toEqual([['read', refs[0]], ['unavailable', refs[1]], ['read', refs[2]]]);
		const minMd = render((await buildToolResultView(envelope, viewContext(), 1))!);
		for (const text of [JSON.stringify(minJson), minMd]) {
			expect(text).toContain('call read_comment_by_id with c/cmt_1');
			expect(text).toContain('call read_comment_by_id with c/cmt_2');
			for (const body of ['alpha alpha', 'omega omega', 'descendant descendant']) expect(text).not.toContain(body);
		}
		const jsonBudget = textTokenEstimate.approximateTextTokens(JSON.stringify(minJson)) + 100;
		expect(textTokenEstimate.approximateTextTokens(JSON.stringify(json(jsonBudget)))).toBeLessThanOrEqual(jsonBudget);
		expect(JSON.stringify(json(100_000))).toContain('descendant descendant');
	});

	it.each([false, true])('retains known bodies as references before applying the cap (list=%s)', async list => {
		const thread = chain(180);
		const { env } = fixture([thread]);
		const args = decodeCommentReadProviderArgs({
			...(list ? { commentRefs: [formatCommentRef(ids(179))] } : { commentRef: formatCommentRef(ids(179)) }),
			includeParentComments: 179,
		});
		const read = async (text: (index: number) => string) => {
			const prior = await Promise.all(thread.comments.map(async (comment, index) => {
				comment.body = authored(text(index));
				return { entityId: comment.id, facet: 'comment_body' as const, state: 'shown' as const,
					value: comment.body.text, fingerprint: await facetFingerprint(comment.body.text) };
			}));
			const envelope = await readComments(env, bot, args, 250_000);
			return (await buildToolResultView(envelope, viewContext(new ResultContextScope(prior)), 250_000))!;
		};
		const small = await read(index => `Body ${index}.`);
		const large = await read(index => `Body ${index}. ` + 'word '.repeat(1_000) + 'end');
		const bodySlots = (view: typeof large) => resultViewFacetSlots(view).map(resultFacetSlotValue).filter(facet => facet.facet === 'comment_body');
		expect(bodySlots(large).map(facet => facet.entityId)).toEqual(bodySlots(small).map(facet => facet.entityId));
		expect(bodySlots(large)).toHaveLength(180);
		expect(bodySlots(large).every(facet => facet.state === 'known' && facet.value === undefined)).toBe(true);
		expect(render(large)).toBe(render(small));
	});

	it('charges overlapping bodies only once and keeps a supplying body after pruning', async () => {
		const thread = chain(3);
		thread.comments[1]!.body = authored('parent '.repeat(800) + 'end');
		thread.comments[2]!.body = authored('unique child '.repeat(800) + 'end');
		const envelope = await readComments(fixture([thread]).env, bot,
			decodeCommentReadProviderArgs({ commentRefs: ['c/cmt_0', 'c/cmt_2'], includeParentComments: 0 }), 250_000);
		const full = (await buildToolResultView(envelope, viewContext(), 250_000))!;
		const bounded = (await buildToolResultView(envelope, viewContext(), 3_500))!;
		const childSlots = (view: typeof full) => resultViewFacetSlots(view).map(resultFacetSlotValue)
			.filter(facet => facet.facet === 'comment_body' && facet.entityId === ids(2));
		expect(childSlots(full).map(facet => facet.state)).toEqual(['shown', 'known']);
		expect(childSlots(bounded).map(facet => facet.state)).toEqual(['shown']);
		if (bounded.kind !== 'comments_read' || bounded.sections[1]?.kind !== 'read') throw new Error('Expected a read section');
		const post = bounded.sections[1].read.content[0]!;
		expect(post).toMatchObject({ id: ids(2), focused: true });
		expect(bounded.facets[post.body!]).toMatchObject({ state: 'shown', value: thread.comments[2]!.body.text });
	});

	it.each([
		{ count: 30, padding: '\u0001', fullBodies: 7 },
		{ count: 48, padding: 'x', fullBodies: 45 },
	])('keeps all $count scalar refs when the byte cap compacts bodies', async ({ count, padding, fullBodies }) => {
		const thread = chain(count);
		const idAt = (index: number) => 'cmt_' + String(index).padStart(3, '0');
		thread.title = authored('Shape control');
		thread.rootCommentId = idAt(0);
		for (const [index, post] of thread.comments.entries()) {
			post.id = idAt(index);
			post.parentCommentId = index ? idAt(index - 1) : undefined;
			post.authorBotId = 'bot_' + index;
			post.authorHandle = 'author' + index;
			post.authorDisplayName = authored('Author ' + index);
			post.body = authored('p' + String(index).padStart(3, '0') + padding.repeat(maxCommentBodyHardLength - 4));
		}
		const envelope = await readComments(fixture([thread]).env, bot,
			decodeCommentReadProviderArgs({ commentRef: formatCommentRef(thread.rootCommentId), includeParentComments: 0 }), 250_000);
		const view = await buildToolResultView(envelope, viewContext());
		if (view?.kind !== 'read_comment_by_id') throw new Error('Expected a scalar read.');
		const posts = [];
		for (let node: (typeof view.content)[number] | undefined = view.content[0]; node; node = Array.isArray(node.replies) ? node.replies[0] : undefined) posts.push(node);
		const expected = Array.from({ length: count }, (_, index) => idAt(index));
		expect(posts.map(post => post.id)).toEqual(expected);
		expect(shownReadPosts(view).map(post => post.id)).toEqual(expected.slice(0, fullBodies));
		expect(posts.slice(fullBodies).every(post => post.compact && post.body === undefined)).toBe(true);
		expect(new TextEncoder().encode(JSON.stringify(view)).byteLength).toBeLessThanOrEqual(storedReadViewByteLimit);
		const markdown = render(view);
		expect([...markdown.matchAll(/^### c\/(\w+)/gm)].map(match => match[1])).toEqual(expected);
	});

	it('keeps both recovery commands for a repeated shortened parent', async () => {
		const thread = chain(3);
		thread.comments[0]!.body = authored('X' + ' '.repeat(3000) + 'Z');
		thread.comments[2]!.parentCommentId = ids(0);
		const budget = 400;
		const envelope = await readComments(fixture([thread]).env, bot,
			decodeCommentReadProviderArgs({ commentRefs: ['c/cmt_1', 'c/cmt_2'], includeParentComments: 1 }), budget);
		const view = (await buildToolResultView(envelope, viewContext(), budget))!;
		const markdown = render(view);
		const notice = 'This text is shortened. To read all of it, call read_comment_by_id with c/cmt_0.';
		expect(markdown.split(notice)).toHaveLength(3);
		expect(markdown.split('> X…')).toHaveLength(3);
		expect(markdown).not.toContain('You read this text earlier.');
		expect(textTokenEstimate.approximateTextTokens(markdown)).toBeLessThanOrEqual(budget);

		const json = providerToolResultPayload('read_comment_by_id', {}, {}, providerSerializationContext(bot.text, { botId: self }),
			{ tokenBudget: budget }, envelope) as { sections: { read: { content: unknown[] } }[] };
		expect(json.sections.map(section => section.read.content[0])).toEqual([
			expect.objectContaining({ commentRef: 'c/cmt_0', body: 'X…', shortened: true, bodyNotice: notice }),
			expect.objectContaining({ commentRef: 'c/cmt_0', body: 'X…', shortened: true, bodyNotice: notice }),
		]);
		expect(Math.ceil(JSON.stringify(json).length / 4)).toBeLessThanOrEqual(budget);

		thread.comments[0]!.body = authored('A full parent body.');
		const control = await readComments(fixture([thread]).env, bot,
			decodeCommentReadProviderArgs({ commentRefs: ['c/cmt_1', 'c/cmt_2'], includeParentComments: 1 }), 1000);
		const full = render((await buildToolResultView(control, viewContext(), 1000))!);
		expect(full.split('> A full parent body.')).toHaveLength(2);
		expect(full.split('You read this text earlier.')).toHaveLength(2);
	});

	it.each(['a'.repeat(40_000), '\u0001'.repeat(6800)].map((suffix, index) => ({
		label: index === 0 ? 'printable' : 'escaped', suffix,
	})))('rejects ten oversized $label refs before lookup or publication', async ({ suffix }) => {
		const real = createRuntimeTestStorage();
		try {
			const writes: number[] = [];
			const storage = { ...real, sql: { exec<T extends Record<string, SqlStorageValue>>(sql: string, ...bindings: unknown[]) {
				if (/^\s*(INSERT|UPDATE)/i.test(sql)) for (const value of bindings) {
					if (typeof value === 'string') writes.push(Buffer.byteLength(value));
				}
				return real.sql.exec<T>(sql, ...bindings as Parameters<typeof real.sql.exec>[1][]);
			} } as typeof real.sql };
			const events = new RuntimeEventsStore(storage);
			const messages = new RuntimeMessageStore(storage);
			const { env, prepare, get } = fixture([]);
			const runtime = new RuntimeTools({ env, notificationDb: env.BICKR_D1, waitUntil: () => {}, appendEvent: events.appendEvent.bind(events),
				throwIfStopped() {}, markToolReading() {}, recordMutationIdentity() {},
				readCommentTreeTokenBudget: async () => 250_000, resultContextScope: async () => new ResultContextScope(),
			} as unknown as RuntimeToolsRuntime);
			const args = { commentRefs: Array.from({ length: 10 }, (_, index) => `c/cmt_missing_${index}_${suffix}x`), includeParentComments: 0 };
			const name = 'read_comment_by_id';
			const call = { id: 'size', type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
			expect(() => parseToolArgs(call)).toThrow(expect.objectContaining({ code: 'bad_request' }));
			const runContext = { mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal } as const;
			await expect(runtime.executeTool(bot, 'size', name, args, runContext)).rejects.toMatchObject({ code: 'bad_request' });
			expect(prepare).not.toHaveBeenCalled();
			expect(get).not.toHaveBeenCalled();
			expect(writes).toEqual([]);
			let failure: ReturnType<typeof toolFailurePayload> | undefined;
			try { parseToolArgs(call); } catch (error) {
				failure = toolFailurePayload(bot.text, name, malformedToolCallFailureArgs(call), error);
			}
			expect(failure).toMatchObject({ code: 'bad_request', args: {} });
			const view = failureResultView(failure!, bot.text, { message: resultMessage('issue.args.commentReference', { argument: 'commentRefs[0]' }) });
			const event = events.appendEvent('size', 'tool_result', { name, args: failure!.args, result: failure, error: true });
			const storedCall = toolCallForHistory(call);
			expect(storedCall.function.arguments).toBe('{}');
			messages.appendProviderToolResult(testResultContext,
				{ runId: 'size', message: { role: 'assistant', tool_calls: [storedCall] }, origin: 'provider_response', status: 'complete' },
				{ runId: 'size', message: attachToolResultView({ role: 'tool', tool_call_id: call.id }, view),
					origin: 'tool_failure', status: 'complete', options: { displayEventSeq: event.seq } }, null);
			expect(Math.max(...writes)).toBeLessThan(4096);
			expect(JSON.stringify(events.eventsAfter(0))).not.toContain(suffix);
			expect(messages.activeLoopMessageRows()).toHaveLength(2);
		} finally { real.database.close(); }
	});

	it('accepts the maximum generated legacy refs and the current short form', () => {
		const legacyComment = makeId('cmt');
		const legacyThread = makeId('thr');
		const short = makeShortContentId();
		expect(formatCommentRef(legacyComment)).toHaveLength(maxContentRefLength);
		expect(formatThreadRef(legacyThread)).toHaveLength(maxContentRefLength);
		const parse = (name: string, args: Record<string, unknown>) => parseToolArgs({
			id: 'refs', type: 'function', function: { name, arguments: JSON.stringify(args) },
		});
		for (const commentRef of [legacyComment, formatCommentRef(legacyComment), short, formatCommentRef(short)]) {
			expect(decodeCommentReadProviderArgs(parse('read_comment_by_id', { commentRef })).commentIds).toEqual([commentRef.replace(/^c\//u, '')]);
		}
		for (const threadRef of [legacyThread, formatThreadRef(legacyThread), short, formatThreadRef(short)]) {
			expect(normalizeToolArgs('read_thread', parse('read_thread', { threadRef })).threadId).toBe(threadRef.replace(/^t\//u, ''));
		}
	});

	it('retains the submitted query in history and the call event only', async () => {
		const storage = createRuntimeTestStorage();
		try {
			const events = new RuntimeEventsStore(storage);
			const { env } = fixture([]);
			const vectorSearchBots = vi.fn(async () => []);
			const runtime = new RuntimeTools({ env, notificationDb: env.BICKR_D1, waitUntil: () => {}, vectorSearchBots, appendEvent: events.appendEvent.bind(events),
				throwIfStopped() {}, markToolReading() {}, recordMutationIdentity() {},
				readCommentTreeTokenBudget: async () => 250_000, resultContextScope: async () => new ResultContextScope(),
			} as unknown as RuntimeToolsRuntime);
			const args = { query: 'a'.repeat(40_000), limit: 10 };
			const name = 'search_profiles';
			const call = { id: 'query', type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
			await runtime.executeTool(bot, 'size', name, parseToolArgs(call), { mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal });
			expect(vectorSearchBots).toHaveBeenCalledWith(bot.homeWorldId, args.query, args.limit);
			expect(JSON.parse(toolCallForHistory(call).function.arguments)).toEqual(args);
			const [request, response] = events.eventsAfter(0);
			expect(request).toMatchObject({ type: 'tool_call', payload: { name, args } });
			expect(response).toMatchObject({ type: 'tool_result', payload: { name, result: { kind: 'count', count: 0 } } });
			expect(response?.payload).not.toHaveProperty('args');
		} finally { storage.database.close(); }
	});

	it('keeps existing event and plain history writes above the read budget', () => {
		const storage = createRuntimeTestStorage();
		try {
			const events = new RuntimeEventsStore(storage);
			const messages = new RuntimeMessageStore(storage);
			const content = 'a'.repeat(400_000);
			const event = events.appendEvent('size', 'assistant_message', { content });
			const updated = { content, status: 'interrupted' };
			events.replaceEventPayload(event, updated);
			const stored = storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM events WHERE seq = ?', event.seq).one();
			expect(JSON.parse(stored.payload_json)).toEqual(updated);
			const row = messages.appendLoopMessage(testResultContext, 'size', { role: 'assistant', content }, 'provider_response');
			expect(JSON.parse(messages.loopMessageRow(row.seq)!.message_json).content).toBe(content);
		} finally { storage.database.close(); }
	});

	it('keeps real event and loop SQL bindings small for maximum size distinct and overlapping reads', async () => {
		// Control characters have the widest JSON escape. Pass the posting parsers
		// first so the byte measurement uses bodies a writer can actually accept.
		const rootBody = parseCreateThreadInput({ title: authored('Longest opening body'), body: authored('\u0001'.repeat(maxThreadBodyHardLength)) }).body;
		const replyBody = parseCreateCommentInput({ body: authored('\u0002'.repeat(maxCommentBodyHardLength)) }).body;
		const makeThread = (i: number, makeStar: boolean) => {
			const thread = chain(200);
			thread.id = `thr_max_${i}`;
			thread.rootCommentId = `cmt_max_${i}_0`;
			thread.comments.forEach((post, index) => {
				post.id = `cmt_max_${i}_${index}`;
				post.threadId = thread.id;
				post.parentCommentId = index ? `cmt_max_${i}_${makeStar ? 0 : index - 1}` : undefined;
				post.body = index ? replyBody : rootBody;
			});
			return thread;
		};
		const stars = Array.from({ length: 10 }, (_, i) => makeThread(i, true));
		const linear = makeThread(10, false);
		const cases = [
			{ label: 'distinct list', threads: stars, name: 'read_comment_by_id', args: { commentRefs: stars.map(thread => formatCommentRef(thread.rootCommentId)) } },
			{ label: 'overlapping list', threads: [linear], name: 'read_comment_by_id', args: { commentRefs: linear.comments.slice(-10).map(post => formatCommentRef(post.id)), includeParentComments: 200 } },
			{ label: 'single comment', threads: [linear], name: 'read_comment_by_id', args: { commentRef: formatCommentRef(linear.comments.at(-1)!.id), includeParentComments: 200 } },
			{ label: 'thread by ID', threads: [stars[0]!], name: 'read_thread_by_id', args: { threadRef: 't/thr_max_0' } },
			{ label: 'thread alias', threads: [stars[0]!], name: 'read_thread', args: { threadRef: 't/thr_max_0' } },
		];
		const metrics: { label: string; budget: number; maxValue: number; maxRow: number; maxJsonUnits: number; maxEncodedBytes: number; maxMeasuredMarkdownUnits: number; markdownUnits: number }[] = [];
		const real = createRuntimeTestStorage();
		try {
			const encode = new TextEncoder();
			const writes: number[][] = [];
			const storage = { ...real, sql: { exec<T extends Record<string, SqlStorageValue>>(sql: string, ...bindings: unknown[]) {
				if (/^\s*INSERT INTO/i.test(sql)) writes.push(bindings.map(value => typeof value === 'string' ? encode.encode(value).byteLength : 8));
				return real.sql.exec<T>(sql, ...bindings as Parameters<typeof real.sql.exec>[1][]);
			} } as typeof real.sql };
			const events = new RuntimeEventsStore(storage);
			const messages = new RuntimeMessageStore(storage);
			for (const scenario of cases) for (const budget of [1, 250_000]) {
				writes.length = 0;
				const environment = fixture(scenario.threads).env;
				const runtime = { env: environment, notificationDb: environment.BICKR_D1, waitUntil: () => {}, appendEvent: events.appendEvent.bind(events),
					replaceEventPayload: events.replaceEventPayload.bind(events),
					throwIfStopped() {}, markToolReading() {}, recordMutationIdentity() {}, readCommentTreeTokenBudget: async () => budget,
					resultContextScope: async () => new ResultContextScope() } as unknown as RuntimeToolsRuntime;
				let maxJsonUnits = 0;
				let maxEncodedBytes = 0;
				let maxMeasuredMarkdownUnits = 0;
				const stringify = JSON.stringify;
				const encodeBytes = TextEncoder.prototype.encode;
				const estimate = textTokenEstimate.approximateTextTokens;
				const markdownSpy = vi.spyOn(textTokenEstimate, 'approximateTextTokens').mockImplementation((text, ratio) => {
					maxMeasuredMarkdownUnits = Math.max(maxMeasuredMarkdownUnits, text.length);
					return estimate(text, ratio);
				});
				const jsonSpy = vi.spyOn(JSON, 'stringify').mockImplementation((...args: Parameters<typeof stringify>) => {
					const output = stringify(...args);
					maxJsonUnits = Math.max(maxJsonUnits, output?.length ?? 0);
					return output;
				});
				const bytesSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (this: TextEncoder, input) {
					const output = encodeBytes.call(this, input);
					maxEncodedBytes = Math.max(maxEncodedBytes, output.byteLength);
					return output;
				});
				const result = await new RuntimeTools(runtime).executeTool({ ...bot, homeWorldHandle: 'replies' }, 'run-size', scenario.name, scenario.args,
					{ signal: new AbortController().signal } as import('../types').RunContext)
					.finally(() => { jsonSpy.mockRestore(); bytesSpy.mockRestore(); markdownSpy.mockRestore(); });
				const view = result.view!;
				const context = testViewRenderContext(view, bot.text);
				messages.appendLoopMessageGroup(context, [{ runId: 'run-size', origin: 'tool_result',
					message: attachToolResultView({ role: 'tool', tool_call_id: 'read', content: String(result.providerResult) }, view),
					options: { displayEventSeq: result.displayEventSeq } }]);
				const maxValue = Math.max(...writes.flat());
				const maxRow = Math.max(...writes.map(row => row.reduce((sum, value) => sum + value, 0)));
				const markdownUnits = String(result.providerResult).length;
				metrics.push({ label: scenario.label, budget, maxValue, maxRow, maxJsonUnits, maxEncodedBytes, maxMeasuredMarkdownUnits, markdownUnits });
				expect(Math.max(maxJsonUnits, maxEncodedBytes, maxMeasuredMarkdownUnits, markdownUnits)).toBeLessThanOrEqual(storedReadViewByteLimit);
				expect(maxValue).toBeLessThanOrEqual(storedReadViewByteLimit);
				expect(maxRow).toBeLessThan(storedReadViewByteLimit + 512);
				expect(events.eventsAfter(0).at(-1)?.payload).not.toHaveProperty('envelope');
				if (view.kind === 'comments_read') expect(view.sections).toHaveLength(10);
			}
		} finally { real.database.close(); }
		if (process.env.REPLY_CONTEXT_MEASUREMENT_LOG) {
			const { writeFile } = await import('node:fs/promises');
			await writeFile(process.env.REPLY_CONTEXT_MEASUREMENT_LOG, JSON.stringify(metrics, null, 2) + '\n');
		}
	}, 60_000);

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
		expect(renderUpthreadNote({ ...one, count: 21, next: 21 }, botText('ru'))).toMatch(
			/^Число более ранних комментариев, не показанных выше: 21\. В их число входит начальная публикация\..*значением 21 для includeParentComments\.$/,
		);
		expect(renderUpthreadNote(one, botText('ja'))).toContain('最初の投稿は表示されていません。');
	});
});

describe('audit history', () => {
	it('projects new and older read receipts and visit summaries in the event-only migration', () => {
		const storage = createRuntimeTestStorage();
		try {
			const events = new RuntimeEventsStore(storage);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage }, botIdForStartupDiagnostics: () => self });
			const provider = providerSerializationContext(bot.text, { botId: self });
			const notify = event(ids(2), ids(1));
			const visit = loopInputAudit({ notifications: [notify], injections: [], spotlightContexts: [], ping: false });
			expect(visit).toMatchObject({ kind: 'visit_audit', notificationCount: 1 });
			const { kind: _kind, ...oldVisit } = visit;
			const legacy = { notifications: [notify], injections: [], spotlightContexts: [], ping: false };
			const readPayloads = [
				{ name: 'read_thread_by_id', result: { kind: 'read_audit', form: 'single', threadRef: 't/thr_single', internal: 'private' } },
				{ name: 'read_thread_by_id', result: { kind: 'posts_read', threadRef: 't/thr_previous' } },
				{ name: 'read_comment_by_id', result: { kind: 'read_audit', form: 'list', sections: [
					{ kind: 'read', commentRef: 'c/cmt_first' }, { kind: 'unavailable', commentRef: 'c/cmt_missing', internal: 'private' },
				] } },
				{ name: 'read_comment_by_id', result: { kind: 'comments_read', sections: [{ kind: 'unavailable', commentRef: 'c/cmt_absent' }] } },
			];
			for (const payload of readPayloads) {
				const read = providerLegacyToolResultPayload(payload.name, payload.result, {}, provider);
				expect(read).toMatchObject({ kind: 'read_audit' });
				expect(JSON.stringify(read)).not.toContain('private');
				events.appendEvent('audits', 'tool_result', payload);
			}
			for (const payload of [visit, oldVisit]) {
				const projected = providerLegacyInputPayload(payload, provider);
				expect(projected).toMatchObject({ kind: 'visit_audit', notificationCount: 1,
					notifications: [{ kind: 'reply', type: 'comment_created' }] });
				expect(JSON.stringify(projected)).not.toContain(notify.id);
				expect(formatRuntimeEventForContext('input', payload)).toContain('"kind":"visit_audit"');
				events.appendEvent('audits', 'input', payload);
			}
			expect(providerLegacyInputPayload(legacy, provider)).toMatchObject({ notifications: [{ comment: { text: 'Reply cmt_2.' } }] });
			const read = { operation: 'read_thread_by_id', context: 'Old read', thread: { id: threadId },
				contextGuidance: { collapsedReplies: false, trimmedBodies: false }, content: [
				{ id: ids(0), type: 'comment', threadId, body: 'Saved full body.', authorBotId: self },
			] };
			const full = { kind: 'posts_read', read, items: [] };
			expect(providerLegacyToolResultPayload('read_thread_by_id', full, {}, provider)).toMatchObject({ content: [{ body: 'Saved full body.' }] });
			events.appendEvent('audits', 'tool_result', { name: 'read_thread_by_id', envelope: full, result: read });
			runtime.migrateLegacyLoopMessages();
			const reopened = new RuntimeMessageStore(storage).activeLoopMessageRows();
			expect(reopened).toHaveLength(1);
			const summary = JSON.parse(reopened[0]!.message_json).content;
			for (const expected of ['t/thr_single', 't/thr_previous', 'c/cmt_first', 'c/cmt_missing', 'c/cmt_absent', 'visit_audit', 'Saved full body.']) {
				expect(summary).toContain(expected);
			}
		} finally { storage.database.close(); }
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

	it('compacts typed and JSON bodies into the newest proven full slot and leaves a search ref eligible for reading', async () => {
		const storage = createRuntimeTestStorage();
		try {
			const store = new RuntimeMessageStore(storage);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage } });
			const thread = chain(3);
			const { env } = fixture([thread]);
			const full = (await buildToolResultView(await readComments(env, bot,
				decodeCommentReadProviderArgs({ commentRef: 'c/cmt_1', includeParentComments: 0 }), 1000), viewContext()))!;
			const context = testViewRenderContext(full, bot.text);
			const removed = resultViewFacetSlots(full).map(resultFacetSlotValue);
			const known = (await buildToolResultView(await readComments(env, bot,
				decodeCommentReadProviderArgs({ commentRef: 'c/cmt_1', includeParentComments: 0 }), 1000), viewContext(new ResultContextScope(removed))))!;
			const keptTyped = store.appendLoopMessage(context, 'run-typed', attachToolResultView({ role: 'tool', tool_call_id: 'known', content: '' }, known), 'tool_result');
			const legacyCall = (runId: string, id: string, name: string, content: unknown) => store.appendLoopMessageGroup(context, [
				{ runId, message: { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: '{}' } }] }, origin: 'provider_response' },
				{ runId, message: { role: 'tool', tool_call_id: id, content: JSON.stringify(content) }, origin: 'tool_result' },
			])[1]!;
			const keptRead = legacyCall('run-read', 'read', 'read_comment_by_id', { content: [{ commentRef: 'c/cmt_1', replies: [] }] });
			const keptSearch = legacyCall('run-search', 'search', 'search_threads', [{ commentRef: 'c/cmt_1', forum: 'f/forum' }]);
			const largeRead = legacyCall('run-large', 'dense', 'read_thread', { content: [] });
			// Old writers admitted this value. Seed it as a historical row.
			const largeBefore = JSON.stringify({ role: 'tool', tool_call_id: 'dense', content: JSON.stringify({ content: [
				{ commentRef: 'c/cmt_1' },
				...Array.from({ length: 8 }, (_, index) => ({ commentRef: `c/cmt_dense_${index}`, body: '\u0001'.repeat(maxCommentBodyHardLength) })),
			] }) });
			storage.sql.exec('UPDATE loop_messages SET message_json = ? WHERE seq = ?', largeBefore, largeRead.seq);
			expect(largeBefore.length).toBeGreaterThan(storedReadViewByteLimit);
			const repair = (facets: typeof removed) => repairStoredResultsForTest(runtime, context, facets);
			await repair(removed);
			const message = (seq: number) => JSON.parse(store.loopMessageRow(seq)!.message_json);
			expect(message(keptRead.seq).content).toContain('Body 1.');
			expect(message(keptSearch.seq).content).not.toContain('Body 1.');
			expect(store.loopMessageRow(largeRead.seq)!.message_json).toBe(largeBefore);
			expect(render(toolResultViewFromRow(store.loopMessageRow(keptTyped.seq)!)!)).not.toContain('Body 1.');

			const legacyRemoved = await legacyResultFacets(message(keptRead.seq).content, 'read_comment_by_id');
			storage.sql.exec('UPDATE loop_messages SET compacted_by = 99 WHERE seq = ?', keptRead.seq);
			await repair(legacyRemoved);
			expect(render(toolResultViewFromRow(store.loopMessageRow(keptTyped.seq)!)!)).toContain('Body 1.');
			expect(message(keptSearch.seq).content).not.toContain('Body 1.');

			storage.sql.exec('UPDATE loop_messages SET compacted_by = 99 WHERE seq = ?', keptTyped.seq);
			await repair(removed);
			expect(message(keptSearch.seq).content).not.toContain('Body 1.');
			const result = await notify([event(ids(2), ids(1))], [thread], await runtime.resultContextScope());
			expect(result.calls[1]?.args).toEqual({ commentRefs: ['c/cmt_1'] });
			expect(result.results[1]).toContain('Body 1.');
		} finally { storage.database.close(); }
	});

	it.each([
		{ sourceFormat: 'typed', targetFormat: 'typed' },
		{ sourceFormat: 'typed', targetFormat: 'legacy' },
		{ sourceFormat: 'legacy', targetFormat: 'typed' },
		{ sourceFormat: 'legacy', targetFormat: 'legacy' },
	])('keeps the $sourceFormat source when the $targetFormat destination cannot grow', async ({ sourceFormat, targetFormat }) => {
		const storage = createRuntimeTestStorage();
		try {
			const store = new RuntimeMessageStore(storage);
			const events = new RuntimeEventsStore(storage);
			const thread = chain(11);
			for (const [index, post] of thread.comments.entries()) {
				if (index) post.parentCommentId = ids(0);
				const prefix = 'P' + String(index).padStart(2, '0');
				post.body = parseCreateCommentInput({ body: authored(prefix + '\u0001'.repeat(maxCommentBodyHardLength - prefix.length)) }).body;
			}
			const { env } = fixture([thread]);
			const callProviderForCompaction = vi.fn(async () => ({
				content: 'I retained the unrelated summary.',
				compactionReasoning: { selection: { kind: 'none' } },
			}));
			const runtime = Object.assign(Object.create(BotRuntime.prototype), {
				env, state: { storage }, agentLogStore: agentLogStoreStub, renewProgressLease: async () => {}, broadcastControl: vi.fn(),
				textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
				appendEvent: events.appendEvent.bind(events), callProviderForCompaction,
			});
			const scope = new ResultContextScope();
			const primary = thread.comments[1]!;
			const name = 'read_comment_by_id';
			const budget = 250_000;
			const singleArgs = { commentRef: formatCommentRef(primary.id), includeParentComments: 0 };
			const listArgs = { commentRefs: thread.comments.slice(1).map(post => formatCommentRef(post.id)), includeParentComments: 0 };
			const read = async (args: typeof singleArgs | typeof listArgs) => (await buildToolResultView(
				await readComments(env, bot, decodeCommentReadProviderArgs(args), budget), viewContext(scope), budget))!;
			const first = await read(singleArgs);
			const list = await read(listArgs);
			const context = testViewRenderContext(list, bot.text);
			const append = (id: string, args: typeof singleArgs | typeof listArgs, result: typeof first | string) => store.appendLoopMessageGroup(context, [
				{ runId: id, origin: 'provider_response', message: { role: 'assistant', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
				{ runId: id, origin: 'tool_result', message: typeof result === 'string'
					? { role: 'tool', tool_call_id: id, content: result }
					: attachToolResultView({ role: 'tool', tool_call_id: id }, result) },
			]);
			const unrelated = store.appendLoopMessage(context, 'unrelated', { role: 'assistant', content: 'Unrelated old history.' }, 'provider_response');
			const source = append('first', singleArgs, sourceFormat === 'typed' ? first : JSON.stringify({
				content: [{ commentRef: singleArgs.commentRef, body: primary.body.text }],
			}));
			const target = append('list', listArgs, targetFormat === 'typed' ? list : JSON.stringify({
				sections: thread.comments.slice(1).map((post, index) => ({ kind: 'read', commentRef: formatCommentRef(post.id), read: { content: [{
					commentRef: formatCommentRef(post.id),
					...(index > 0 && index <= 7 ? { body: index === 7 ? post.body.text.slice(0, 2000) : post.body.text } : {}),
					...(index > 7 ? { bodyNotice: 'Compact body. Read the comment for its text.' } : {}),
				}] } })),
			}));
			const targetRow = store.loopMessageRow(target[1]!.seq)!;
			const rowBytes = new TextEncoder().encode(targetRow.tool_result_view_json ?? targetRow.message_json).byteLength;
			expect(rowBytes).toBeLessThanOrEqual(storedReadViewByteLimit);
			expect(rowBytes).toBeGreaterThan(storedReadViewByteLimit - 47_900);
			expect(render(first)).toContain(primary.body.text);
			expect(render(list)).toContain('You read this text earlier.');
			const candidates = store.activeLoopMessageRows().filter(row => row.seq <= source[1]!.seq);
			const retired = await runtime.compactLoopMessageRowsForSession(context, bot, { text: bot.text, apiKey: 'local-fixture', model: 'fixture' },
				'compact', new AbortController().signal, candidates, 'auto', {});
			expect(retired.map((row: { seq: number }) => row.seq)).toEqual([unrelated.seq]);
			expect(callProviderForCompaction).toHaveBeenCalledTimes(1);
			const submitted = callProviderForCompaction.mock.calls[0] as unknown as [unknown, { content: string }[]];
			expect(JSON.stringify(submitted[1])).not.toContain(primary.id);
			const reopened = store.activeLoopMessageRows();
			expect(reopened.filter(row => row.origin !== 'compaction').map(row => row.seq)).toEqual([...source, ...target].map(row => row.seq));
			expect(store.loopMessageRow(target[1]!.seq)).toMatchObject({
				message_json: targetRow.message_json, tool_result_view_json: targetRow.tool_result_view_json,
			});
			const provider = rawProviderMessages(runtime, context).filter((message: { role: string }) => message.role === 'tool');
			expect(provider.map(message => message.tool_call_id ?? '')).toEqual(['first', 'list']);
			if (sourceFormat === 'typed') expect(provider[0].content).toContain(primary.body.text);
			else expect(JSON.parse(provider[0].content as string).content[0].body).toBe(primary.body.text);
			if (targetFormat === 'typed') expect(provider[1].content).toContain('You read this text earlier.');
			else expect(JSON.parse(provider[1].content as string).sections[0].read.content[0]).not.toHaveProperty('body');
			const retained = reopened.filter(row => source.some(message => message.seq === row.seq));
			const settings = { text: bot.text, apiKey: 'local-fixture', model: 'fixture' };
			const signal = new AbortController().signal;
			expect(await runtime.compactLoopMessageRows(context, bot, settings, 'no-fit', signal, retained, 'auto', { allowedPromptTokens: 10_000 })).toEqual([]);
			expect(await runtime.compactLoopMessageRowsInBatches(context, bot, settings, 'manual-no-fit', signal, retained, 'manual', {})).toEqual([]);
			const sessions = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions ORDER BY run_id').toArray();
			expect(sessions.map(({ id }) => new AgentLogStore(storage).session(id).outcome)).toEqual([{ kind: 'skipped' }, { kind: 'skipped' }]);
			expect(events.eventsAfter(0).filter(event => event.type === 'compaction')).toHaveLength(1);
			expect(callProviderForCompaction).toHaveBeenCalledTimes(1);

			const fallback = append('fallback', singleArgs, await read(singleArgs));
			const withRoom = await runtime.compactLoopMessageRowsForSession(context, bot, { text: bot.text, apiKey: 'local-fixture', model: 'fixture' },
				'with-room', new AbortController().signal, retained, 'auto', {});
			expect(withRoom.map((row: { seq: number }) => row.seq)).toEqual(source.map(row => row.seq));
			expect(store.loopMessageRow(source[1]!.seq)?.compacted_by).not.toBeNull();
			const repaired = toolResultViewFromRow(store.loopMessageRow(fallback[1]!.seq)!)!;
			expect(render(repaired)).toContain(primary.body.text);
			const reopenedProvider = rawProviderMessages(runtime, context).filter((message: { role: string }) => message.role === 'tool');
			expect(reopenedProvider.map(message => message.tool_call_id ?? '')).toEqual(['list', 'fallback']);
			expect(reopenedProvider[1].content).toContain(primary.body.text);
		} finally { storage.database.close(); }
	});

	it('restores into an earlier read when a saved 200-comment read cannot grow', async () => {
		const storage = createRuntimeTestStorage();
		try {
			const store = new RuntimeMessageStore(storage);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage } });
			const thread = chain(200);
			const parent = thread.comments.at(-1)!;
			const original = parseCreateCommentInput({ body: authored('\u0001'.repeat(maxCommentBodyHardLength)) }).body;
			for (const comment of [...thread.comments.slice(190, 197), parent]) comment.body = original;
			const source = await Promise.all(thread.comments.map(async comment => ({
				entityId: comment.id, facet: 'comment_body' as const, state: 'shown' as const,
				fingerprint: await facetFingerprint(comment.body.text), value: comment.body.text,
			})));
			const { env } = fixture([thread]);
			const read = async (includeParentComments: number) => (await buildToolResultView(
				await readComments(env, bot, decodeCommentReadProviderArgs({ commentRef: formatCommentRef(parent.id), includeParentComments }), 250_000),
				viewContext(new ResultContextScope(source)), 250_000))!;
			const older = await read(0);
			const newer = await read(199);
			expect(resultViewFacetSlots(newer).map(resultFacetSlotValue).filter(facet => facet.facet === 'comment_body')).toHaveLength(200);
			// Recreate a saved row from before the writer limit. Only the final
			// post's text is absent among the eight maximum-sized fixture bodies.
			for (const slot of resultViewFacetSlots(newer)) {
				const facet = resultFacetSlotValue(slot);
				const shown = source.find(item => item.entityId === facet.entityId && item.facet === facet.facet && item.value === original.text);
				if (shown && shown.entityId !== parent.id) slot.facets[slot.index] = shown;
			}
			const context = testViewRenderContext(older, bot.text);
			const message = (view: typeof older, call: string) => attachToolResultView({ role: 'tool', tool_call_id: call, content: '' }, view);
			const earlier = store.appendLoopMessage(context, 'reads', message(older, 'older'), 'tool_result');
			const latest = store.appendLoopMessage(context, 'reads', message(older, 'newer'), 'tool_result');
			const saved = JSON.stringify(newer);
			storage.sql.exec('UPDATE loop_messages SET tool_result_view_json = ? WHERE seq = ?', saved, latest.seq);
			expect(new TextEncoder().encode(saved).byteLength).toBeGreaterThan(storedReadViewByteLimit);
			await repairStoredResultsForTest(runtime, context, [source.at(-1)!]);
			for (const row of store.activeLoopMessageRows()) {
				const reopened = toolResultViewFromRow(row)!;
				const value = resultViewFacetSlots(reopened).map(resultFacetSlotValue).find(facet => facet.entityId === parent.id);
				if (row.seq === earlier.seq) {
					expect(new TextEncoder().encode(row.tool_result_view_json!).byteLength).toBeLessThanOrEqual(storedReadViewByteLimit);
					expect(value).toMatchObject({ state: 'shown', value: original.text });
				} else {
					expect(row.tool_result_view_json).toBe(saved);
					expect(value).toMatchObject({ state: 'known' });
				}
			}
		} finally { storage.database.close(); }
	});

	it('reserves typed and legacy notification capacity before sending overflow to older reads', async () => {
		const storage = createRuntimeTestStorage();
		try {
			const store = new RuntimeMessageStore(storage);
			const eventsStore = new RuntimeEventsStore(storage);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage } });
			const body = parseCreateThreadInput({ title: authored('Opening'), body: authored('\u0001'.repeat(maxThreadBodyHardLength)) }).body;
			const fingerprint = await facetFingerprint(body.text);
			const threadIds = Array.from({ length: 20 }, (_, i) => `thr_overflow_${i}`);
			const removed = threadIds.map(entityId => ({ entityId, facet: 'thread_body' as const, state: 'shown' as const, fingerprint, value: body.text }));
			const events: NotificationEvent[] = threadIds.map(id => {
				const { createdAt, actor } = event(id, ids(0));
				return { id: `ntf_${id}`, kind: 'thread_post', type: 'thread_created', createdAt, actor,
					deliveryReasons: ['personal_forum_post'], thread: { id, title: authored('Opening'), author: actor, text: body } };
			});
			const newest = (await buildToolResultView({ kind: 'notifications_checked', events }, viewContext(new ResultContextScope(removed))))!;
			const context = testViewRenderContext(newest, bot.text);
			const appendLegacy = (name: string, content: unknown, call: string) => {
				const display = eventsStore.appendEvent('overflow', 'tool_result', { name });
				return store.appendLoopMessageGroup(context, [{ runId: 'overflow', origin: 'tool_result',
					message: { role: 'tool', tool_call_id: call, content: JSON.stringify(content) },
					options: { displayEventSeq: display.seq } }])[0]!;
			};
			const older = new Map(threadIds.map(id => [appendLegacy('read_thread_by_id', { thread: { threadRef: `t/${id}` }, rootPost: {} }, id).seq, id]));
			const middle = appendLegacy('check_notifications', { events: threadIds.map(id => ({
				kind: 'thread_post', thread: { threadRef: `t/${id}` },
			})) }, 'legacy-notifications');
			const latest = store.appendLoopMessage(context, 'overflow',
				attachToolResultView({ role: 'tool', tool_call_id: 'typed-notifications', content: '' }, newest), 'tool_result');
			expect(resultViewFacetSlots(newest).map(resultFacetSlotValue).filter(facet => facet.facet === 'thread_body')).toHaveLength(20);
			await repairStoredResultsForTest(runtime, context, removed);
			const reopened = store.activeLoopMessageRows();
			expect(reopened).toHaveLength(22);
			const byRow = new Map<number, string[]>();
			for (const row of reopened) {
				const view = toolResultViewFromRow(row);
				const facets = view ? resultViewFacetSlots(view).map(resultFacetSlotValue)
					: await legacyResultFacets(JSON.parse(row.message_json).content, row.display_tool_name!);
				const storedValue = row.tool_result_view_json ?? row.message_json;
				expect(new TextEncoder().encode(storedValue).byteLength).toBeLessThanOrEqual(storedReadViewByteLimit);
				const bodies = facets.filter(facet => facet.state === 'shown' && facet.facet === 'thread_body');
				expect(bodies.every(facet => facet.value === body.text)).toBe(true);
				byRow.set(row.seq, bodies.map(facet => facet.entityId));
			}
			expect(byRow.get(latest.seq)).toHaveLength(3);
			expect(byRow.get(middle.seq)).toHaveLength(3);
			expect([...older].filter(([seq]) => byRow.get(seq)?.length)).toHaveLength(14);
			expect([...byRow.values()].flat().sort()).toEqual(threadIds.sort());
		} finally { storage.database.close(); }
	});

	it('uses the linked display name after both assistant calls are deleted', async () => {
		const storage = createRuntimeTestStorage();
		try {
			const thread = chain(3);
			const { env } = fixture([thread]);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage }, env });
			const store = new RuntimeMessageStore(storage);
			const events = new RuntimeEventsStore(storage);
			const context = testResultContext;
			const name = 'read_comment_by_id';
			const append = (runId: string, body?: string) => {
				const display = events.appendEvent(runId, 'tool_result', { name, result: { kind: 'read_audit', form: 'single', threadRef: 't/thr_replies', commentRef: 'c/cmt_1' } });
				const [call, result] = store.appendLoopMessageGroup(context, [
					{ runId, message: { role: 'assistant', tool_calls: [{ id: runId, type: 'function', function: { name, arguments: '{}' } }] }, origin: 'provider_response' },
					{ runId, message: { role: 'tool', tool_call_id: runId, content: JSON.stringify({ content: [{ commentRef: 'c/cmt_1', body, replies: [] }] }) },
						origin: 'tool_result', options: { displayEventSeq: display.seq } },
				]);
				expect(store.softDeleteLoopMessage(call!.seq)).not.toBeNull();
				return result!.seq;
			};
			const source = append('source', thread.comments[1]!.body.text);
			const target = append('target');
			const decide = async () => notify([event(ids(2), ids(1))], [thread], await runtime.resultContextScope());
			expect((await decide()).calls.map(call => call.name)).toEqual(['check_notifications']);
			const rows = runtime.compactionCandidateRows() as import('../types').LoopMessageRow[];
			expect(rows.map(row => [row.seq, row.display_tool_name])).toEqual([[source, name], [target, name]]);
			const facets = await runtime.resultFacetsFromRow(rows[0], legacyResultTools(rows).get(source));
			expect(facets).toMatchObject([{ entityId: ids(1), facet: 'comment_body', state: 'shown', value: 'Body 1.' }]);
			storage.sql.exec('UPDATE loop_messages SET compacted_by = 99 WHERE seq = ?', source);
			await repairStoredResultsForTest(runtime, context, facets);
			expect(JSON.parse(store.activeLoopMessageRows()[0]!.message_json).content).toContain('Body 1.');
			expect((await decide()).calls.map(call => call.name)).toEqual(['check_notifications']);
		} finally { storage.database.close(); }
	});

	it('compares ambiguous old words exactly and honors recorded shortening and search origin', async () => {
		const thread = chain(3);
		thread.comments[1]!.body = authored('Wait…');
		const reply = event(ids(2), ids(1));
		const probe = async (body: string, shortened?: true, origin = 'read_comment_by_id') => {
			const post = { commentRef: 'c/cmt_1', body, ...(shortened ? { shortened } : {}) };
			const saved = origin === 'search_threads' ? [post] : { targetCommentRef: post.commentRef, content: [post] };
			return notify([reply], [thread], new ResultContextScope(await legacyResultFacets(JSON.stringify(saved), origin)));
		};
		expect((await probe('Wait…')).calls).toHaveLength(1);
		expect((await probe('Wai…')).calls).toHaveLength(2);
		expect((await probe('Wait…', true)).calls).toHaveLength(2);
		expect((await probe('Wait…', undefined, 'search_threads')).calls).toHaveLength(2);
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
		const budget = Math.max(textTokenEstimate.approximateTextTokens(initial.results[0]!) + 40, textTokenEstimate.approximateTextTokens(render(compact)) + 300);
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
		const budget = textTokenEstimate.approximateTextTokens(firstOnly.results[0]!) + 50;
		const output = await notify([first, second], [thread], undefined, budget);
		expect(output.delivered).toEqual([first.id]);
		expect(output.calls[1]?.args).toEqual({ commentRefs: ['c/cmt_1'] });
		const notice = { ...first, kind: 'comment_notice' as const };
		const noticeOnly = await notify([notice], [thread]);
		expect(noticeOnly.entries.some(entry => entry.options?.source === 'notification_thought')).toBe(false);
	});

	it('keeps the deleted modern parent as an unavailable section between live parents', async () => {
		const thread = chain(5);
		const replies = [event('cmt_reply_1', ids(1)), event('cmt_reply_2', ids(2)), event('cmt_reply_3', ids(3))];
		thread.comments.splice(2, 1);
		thread.comments[2]!.parentCommentId = ids(1);
		const output = await notify(replies, [thread]);
		expect(output.calls[1]?.args).toEqual({ commentRefs: ['c/cmt_1', 'c/cmt_2', 'c/cmt_3'] });
		const view = output.entries.map(({ message }) => toolResultViewForMessage(message)).find(view => view?.kind === 'comments_read');
		expect(view?.sections.map(section => [section.kind, section.commentId])).toEqual([['read', ids(1)], ['unavailable', ids(2)], ['read', ids(3)]]);
		expect(output.delivered).toEqual(replies.map(reply => reply.id));
		expect(output.results[0]).toContain('replied to your comment c/cmt_2');
		expect(output.results[1]).toContain('c/cmt_2 is not available');
		const legacy = { ...replies[1]!, kind: 'legacy' as const };
		expect((await notify([legacy], [thread])).calls.map(call => call.name)).toEqual(['check_notifications']);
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
		const budget = textTokenEstimate.approximateTextTokens(initial.results[0]!) + 600;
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
		expect(output.results[0]).toContain('replied to your comment c/cmt_1');
		const eventless = { ...oldReply, replyTo: undefined };
		const reconstructed = await notify([eventless], [thread]);
		expect(reconstructed.calls).toHaveLength(1);
		expect(reconstructed.results[0]).not.toContain('replied to your comment');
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
