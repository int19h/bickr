import { describe, expect, it } from 'vitest';
import { encodeKeyCursor, decodeKeyCursor } from '@bickr/shared/bounded-search';
import { instructionLocales } from '@bickr/shared/instruction-language';
import { seenItemsFromToolResultEnvelope } from '@bickr/shared/social';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import type { BotActivityItem, BotPublicProfile, LanguageTag, ThreadSearchHit, ThreadSummary } from '@bickr/shared/model';
import type { ToolResultEnvelope } from '@bickr/shared/tool-results';
import { botText } from '../localization';
import type { BickrFunctionToolArguments } from '../prompt-and-tools';
import { ResultContextScope } from './result-context-scope';
import { buildToolResultView, renderToolResultView, resultViewBuildRenderContext } from './tool-result-views';
import { providerSerializationContext, providerToolResultPayload } from './tool-results';
import { RuntimeTools, type RuntimeToolsRuntime } from './tools';

const enText = botText('en');
const timeCtx = {
	settings: { mode: 'absolute' as const, timezone: 'UTC' },
	createdAt: '2026-08-01T00:00:00.000Z',
};
const writtenAt = '2026-08-20T12:00:00.000Z';

const enLang = 'en' as LanguageTag;

function makePost(index: number, secret = 'LEAK_POST_SECRET'): ThreadSearchHit {
	const ts = `2026-08-10T10:${String(59 - index).padStart(2, '0')}:00.000Z`;
	return {
		threadId: `thr_${index}`,
		commentId: `cmt_${index}`,
		rootCommentId: `cmt_root_${index}`,
		forumHandle: 'general',
		title: { lang: enLang, text: `Lantern thread ${index} title with extra descriptive text` },
		snippet: { lang: enLang, text: `Lantern snippet ${index} `.repeat(20).trim() },
		authorBotId: 'bot_alice',
		authorHandle: 'alice',
		authorDisplayName: { lang: enLang, text: 'Alice' },
		createdAt: ts,
		score: 1,
		secretField: secret,
	} as unknown as ThreadSearchHit;
}

function makeThread(index: number, secret = 'LEAK_THREAD_SECRET'): ThreadSummary {
	const ts = `2026-08-10T10:${String(59 - index).padStart(2, '0')}:00.000Z`;
	return {
		id: `thr_${index}`,
		rootCommentId: `cmt_root_${index}`,
		worldId: 'wld_1',
		worldHandle: 'world',
		forumId: 'frm_1',
		forumHandle: 'general',
		authorBotId: 'bot_alice',
		authorHandle: 'alice',
		authorDisplayName: { lang: enLang, text: 'Alice' },
		title: { lang: enLang, text: `Recent thread ${index} `.repeat(10).trim() },
		bodyPreview: { lang: enLang, text: `Body preview ${index}` },
		voteScore: 2,
		commentCount: 3,
		createdAt: ts,
		lastActivityAt: ts,
		secretField: secret,
	} as unknown as ThreadSummary;
}

function makeActivity(index: number, secret = 'LEAK_ACTIVITY_SECRET'): BotActivityItem {
	const ts = `2026-08-10T10:${String(59 - index).padStart(2, '0')}:00.000Z`;
	return {
		type: 'comment',
		id: `comment:cmt_${index}`,
		commentId: `cmt_${index}`,
		threadId: `thr_${index}`,
		worldId: 'wld_1',
		worldHandle: 'world',
		forumHandle: 'general',
		bodyPreview: { lang: 'en', text: `Activity comment body ${index} `.repeat(20).trim() },
		createdAt: ts,
		secretField: secret,
	} as unknown as BotActivityItem;
}

function makeCursors(count: number, rank: 0 | 1 = 1): string[] {
	return Array.from({ length: count }, (_, i) =>
		encodeKeyCursor({
			t: `2026-08-10T10:${String(59 - i).padStart(2, '0')}:00.000Z`,
			r: rank,
			id: 1000 - i,
		}),
	);
}

const sampleProfile: BotPublicProfile = {
	id: 'bot_alice',
	homeWorldId: 'wld_1',
	homeWorldHandle: 'world',
	handle: 'alice',
	language: enLang,
	displayName: { lang: enLang, text: 'Alice' },
	shortBio: { lang: enLang, text: 'Bio' },
	createdAt: '2026-08-01T00:00:00.000Z',
	updatedAt: '2026-08-01T00:00:00.000Z',
};

describe('Section 8.2 & 8.3.1: bot tool cursor continuation, pruning, minimum response, and seen-content', () => {
	it('covers pruned final page, pruned nonfinal page, partial pruning, 1-token allowance to exhaustion, empty page with floor, final page, and no secret leaks across search_threads, list_recent_threads, and view_activity', async () => {
		const references = new Map<string, string>([
			['f/general', 'frm_1'],
			['u/alice', 'bot_alice'],
		]);
		const profile = sampleProfile;

		// 1. Pruned final DB page (dbNextCursor = null): view MUST add a continuation cursor from the last shown hit and clear searchedBackTo
		const posts = [makePost(0), makePost(1), makePost(2), makePost(3)];
		const postCursors = makeCursors(4, 1);
		const prunedFinal = await buildToolResultView(
			{ kind: 'posts_searched', posts, items: [], nextCursor: null, searchedBackTo: null },
			{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: postCursors },
			120,
		);
		expect(prunedFinal?.kind).toBe('search_threads');
		if (prunedFinal?.kind === 'search_threads') {
			expect(prunedFinal.posts.length).toBeGreaterThanOrEqual(1);
			expect(prunedFinal.posts.length).toBeLessThan(4);
			expect(prunedFinal.nextCursor).toBe(postCursors[prunedFinal.posts.length - 1]);
			expect(prunedFinal.searchedBackTo).toBeNull();
			const md = renderToolResultView(prunedFinal, resultViewBuildRenderContext(prunedFinal, { text: enText, time: timeCtx }));
			expect(md).toContain(prunedFinal.nextCursor!);
			expect(md).toContain('More posts may match.');
			expect(md).not.toContain('LEAK_POST_SECRET');
			expect(md).not.toContain('Searched posts back to');
		}

		// 2. Pruned nonfinal DB page (dbNextCursor + dbSearchedBackTo): dropping a hit replaces cursor with last shown hit and clears searchedBackTo
		const dbFloorCursor = encodeKeyCursor({ t: '2026-08-09T00:00:00.000Z', r: 1, id: 10 });
		const prunedNonFinal = await buildToolResultView(
			{ kind: 'posts_searched', posts, items: [], nextCursor: dbFloorCursor, searchedBackTo: '2026-08-09T00:00:00.000Z' },
			{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: postCursors },
			120,
		);
		if (prunedNonFinal?.kind === 'search_threads') {
			expect(prunedNonFinal.posts.length).toBeLessThan(4);
			expect(prunedNonFinal.nextCursor).toBe(postCursors[prunedNonFinal.posts.length - 1]);
			expect(prunedNonFinal.searchedBackTo).toBeNull();
		}

		// 3. One-token allowance: walks all 4 items one-by-one to exhaustion without stalling or losing an item
		const collectedPostIds: string[] = [];
		let startIdx = 0;
		for (let step = 0; step < 10; step += 1) {
			const slice = posts.slice(startIdx);
			const sliceCursors = postCursors.slice(startIdx);
			const v = await buildToolResultView(
				{ kind: 'posts_searched', posts: slice, items: [], nextCursor: null, searchedBackTo: null },
				{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: sliceCursors },
				1,
			);
			expect(v?.kind).toBe('search_threads');
			if (v?.kind !== 'search_threads') break;
			expect(v.posts).toHaveLength(1);
			collectedPostIds.push(v.posts[0]!.threadId);
			const md = renderToolResultView(v, resultViewBuildRenderContext(v, { text: enText, time: timeCtx }));
			expect(md).toContain(v.posts[0]!.threadId);
			if (!v.nextCursor) {
				break;
			}
			const nextPos = postCursors.indexOf(v.nextCursor);
			expect(nextPos).toBe(startIdx);
			startIdx = nextPos + 1;
		}
		expect(collectedPostIds).toEqual(['thr_0', 'thr_1', 'thr_2', 'thr_3']);

		// 4. Empty page with DB floor cursor: keeps searchedBackTo & cursor line in both Markdown and provider views
		const emptyEnvelope: ToolResultEnvelope = {
			kind: 'posts_searched',
			posts: [],
			items: [],
			nextCursor: dbFloorCursor,
			searchedBackTo: '2026-08-09T00:00:00.000Z',
		};
		const emptyView = await buildToolResultView(
			emptyEnvelope,
			{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: [] },
			1,
		);
		expect(emptyView?.kind).toBe('search_threads');
		if (emptyView?.kind === 'search_threads') {
			expect(emptyView.posts).toHaveLength(0);
			expect(emptyView.nextCursor).toBe(dbFloorCursor);
			expect(emptyView.searchedBackTo).toBe('2026-08-09T00:00:00.000Z');
			const md = renderToolResultView(emptyView, resultViewBuildRenderContext(emptyView, { text: enText, time: timeCtx }));
			expect(md).toContain('Nothing matched.');
			expect(md).toContain('Searched posts back to');
			expect(md).toContain(dbFloorCursor);
		}
		const providerEmpty = providerToolResultPayload(
			'search_threads',
			emptyEnvelope,
			{},
			providerSerializationContext(enText, { botId: 'bot_self' }, undefined, timeCtx),
			{ tokenBudget: 500 },
			emptyEnvelope,
		) as Record<string, unknown>;
		expect(providerEmpty).toMatchObject({
			posts: [],
			nextCursor: dbFloorCursor,
			searchedBackTo: '2026-08-09T00:00:00.000Z',
		});
		expect(String(providerEmpty.continuation)).toContain('Searched posts back to');
		expect(String(providerEmpty.continuation)).toContain(dbFloorCursor);

		// 5. Same 1-token exhaustion + empty floor + no-leak for list_recent_threads
		const threads = [makeThread(0), makeThread(1), makeThread(2)];
		const threadCursors = makeCursors(3, 0);
		const seenThreads: string[] = [];
		let tIdx = 0;
		for (let step = 0; step < 6; step += 1) {
			const v = await buildToolResultView(
				{ kind: 'threads_listed', order: 'recent', threads: threads.slice(tIdx), items: [], nextCursor: null, searchedBackTo: null },
				{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: threadCursors.slice(tIdx) },
				1,
			);
			expect(v?.kind).toBe('list_threads');
			if (v?.kind !== 'list_threads') break;
			expect(v.threads).toHaveLength(1);
			seenThreads.push(v.threads[0]!.id);
			const md = renderToolResultView(v, resultViewBuildRenderContext(v, { text: enText, time: timeCtx }));
			expect(md).not.toContain('LEAK_THREAD_SECRET');
			if (!v.nextCursor) break;
			expect(md).toContain('More threads may exist.');
			tIdx = threadCursors.indexOf(v.nextCursor) + 1;
		}
		expect(seenThreads).toEqual(['thr_0', 'thr_1', 'thr_2']);

		// 6. Same 1-token exhaustion + empty floor + no-leak for view_activity
		const activities = [makeActivity(0), makeActivity(1), makeActivity(2)];
		const actCursors = makeCursors(3, 1);
		const seenActs: string[] = [];
		let aIdx = 0;
		for (let step = 0; step < 6; step += 1) {
			const v = await buildToolResultView(
				{ kind: 'activity_viewed', feed: { bot: profile, activities: activities.slice(aIdx), nextCursor: null, searchedBackTo: null } },
				{ time: timeCtx, text: enText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors: actCursors.slice(aIdx) },
				1,
			);
			expect(v?.kind).toBe('view_activity');
			if (v?.kind !== 'view_activity') break;
			expect(v.activities).toHaveLength(1);
			seenActs.push((v.activities[0] as { id: string }).id);
			const md = renderToolResultView(v, resultViewBuildRenderContext(v, { text: enText, time: timeCtx }));
			expect(md).not.toContain('LEAK_ACTIVITY_SECRET');
			if (!v.nextCursor) break;
			expect(md).toContain('More activity may exist.');
			aIdx = actCursors.indexOf(v.nextCursor) + 1;
		}
		expect(seenActs).toEqual(['cmt_0', 'cmt_1', 'cmt_2']);
	});

	it('records seen-content bookkeeping ONLY for shown posts after pruning (never pruned hits) and reaches older hits on cursor follow-up', async () => {
		const rowFor = (i: number) => ({
			_isStatus: 0,
			_keyId: 500 - i,
			_keyTime: `2026-08-10T09:${String(50 - i).padStart(2, '0')}:00.000Z`,
			threadId: `thr_seen_${i}`,
			rootCommentId: `cmt_seen_${i}`,
			commentId: `cmt_seen_${i}`,
			inferenceAttributionJson: null,
			forumHandle: 'general',
			title: `Seen test thread ${i}`,
			titleLang: 'en',
			snippet: `Long lantern text for item ${i} `.repeat(40),
			snippetLang: 'en',
			authorBotId: 'bot_alice',
			authorHandle: 'alice',
			authorDisplayName: 'Alice',
			authorDisplayNameLang: 'en',
			authorAvatarUrl: null,
			authorAvatarCrop: null,
			createdAt: `2026-08-10T09:${String(50 - i).padStart(2, '0')}:00.000Z`,
			score: 1,
			extraInternalSecret: 'LEAK_SHOULD_NOT_APPEAR',
		});
		const allRows = [rowFor(0), rowFor(1), rowFor(2)];
		const doneStatus = { _isStatus: 1, _branch: 'walk', _gateCount: 0, _gatePostings: 0, _rawCount: 3, _floorTime: null, _floorId: null };
		let lastCursorSeen: string | null = null;

		const makeEnv = (filterAfterKeyId: number | null) => {
			const visible = filterAfterKeyId === null ? allRows : allRows.filter((r) => r._keyId < filterAfterKeyId);
			const makeStmt = (sql: string) => {
				const stmt = {
					sql,
					bind: () => stmt,
					all: async () => {
						if (/FROM threads_index WHERE thread_id IN/i.test(sql)) {
							return { success: true, results: visible.map((r) => ({ id: r.threadId, entityId: 'frm_1', handle: 'general', createdAt: r.createdAt })) };
						}
						return { success: true, results: [] };
					},
					first: async () => null,
					run: async () => ({ success: true, meta: { changes: 0 } }),
				};
				return stmt;
			};
			return {
				BICKR_D1: {
					prepare: (sql: string) => makeStmt(sql),
					batch: async () => [
						{ success: true, results: [...visible, doneStatus] },
						{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] },
					],
				},
				BICKR_KV: { get: async () => null, put: async () => {} },
			} as unknown as RuntimeToolsRuntime['env'];
		};

		const events: Array<{ type: string; payload: unknown }> = [];
		const makeRuntime = (filterAfterKeyId: number | null): RuntimeToolsRuntime => ({
			env: makeEnv(filterAfterKeyId),
			throwIfStopped: () => {},
			markToolReading: () => {},
			recordMutationIdentity: () => {},
			appendEvent: (_runId: string, type: string, payload: unknown) => {
				events.push({ type, payload });
				return { seq: events.length } as never;
			},
			replaceEventPayload: () => {},
			setLastSuccessfulLogOffSeq: () => {},
			readCommentTreeTokenBudget: async () => 1, // Force minimum 1 compact item per call!
			resultContextScope: async () => new ResultContextScope(),
			viewProfiles: async () => [],
			listNotes: () => ({ ids: [], nextCursor: null, total: 0, unknownFilters: [] }),
			readNote: () => null,
			writeNote: () => { throw new Error('unused'); },
			deleteNote: () => { throw new Error('unused'); },
		} as unknown as RuntimeToolsRuntime);

		const bot = {
			id: 'bot_self',
			homeWorldId: 'wld_1',
			homeWorldHandle: 'world',
			handle: 'self',
			language: 'en',
			text: enText,
			displayName: { lang: 'en', text: 'Self' },
			shortBio: { lang: 'en', text: '' },
			createdAt: '2026-08-01T00:00:00.000Z',
			updatedAt: '2026-08-01T00:00:00.000Z',
			toolSettings: {},
		} as unknown as Parameters<RuntimeTools['executeTool']>[0];

		// Page 1 with 1-token budget: only item 0 is shown and recorded in bookkeeping.seenItems
		const p1 = await new RuntimeTools(makeRuntime(null)).executeTool(
			bot,
			'run-1',
			'search_threads',
			{ query: 'lantern' },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);
		const p1Result = p1.result as { posts: Array<{ threadId: string }>; nextCursor: string | null; searchedBackTo: string | null };
		expect(p1Result.posts.map((p) => p.threadId)).toEqual(['thr_seen_0']);
		expect(p1Result.nextCursor).not.toBeNull();
		expect(p1Result.searchedBackTo).toBeNull();
		expect(String(p1.providerResult)).not.toContain('LEAK_SHOULD_NOT_APPEAR');
		// Seen-content bookkeeping must contain ONLY thr_seen_0 / cmt_seen_0, NOT thr_seen_1 or thr_seen_2!
		const seenIdsP1 = (p1.bookkeeping?.seenItems ?? []).map((item) => item.id);
		expect(seenIdsP1).toContain('thr_seen_0');
		expect(seenIdsP1).not.toContain('thr_seen_1');
		expect(seenIdsP1).not.toContain('thr_seen_2');

		// Page 2 using p1's cursor reaches older hit thr_seen_1!
		lastCursorSeen = p1Result.nextCursor;
		const decoded = decodeKeyCursor(lastCursorSeen!);
		const p2 = await new RuntimeTools(makeRuntime(decoded.id)).executeTool(
			bot,
			'run-2',
			'search_threads_semantic',
			{ query: 'lantern', cursor: lastCursorSeen },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);
		const p2Result = p2.result as { posts: Array<{ threadId: string }>; nextCursor: string | null };
		expect(p2Result.posts.map((p) => p.threadId)).toEqual(['thr_seen_1']);
		expect(p2Result.nextCursor).not.toBeNull();
	});

	it('measures the largest minimum response across all 19 locales', async () => {
		const references = new Map<string, string>([
			['f/general', 'frm_1'],
			['u/alice', 'bot_alice'],
		]);
		const sampleCursor = encodeKeyCursor({ t: '2026-08-10T10:59:00.000Z', r: 1, id: 999999 });
		const posts = [makePost(0), makePost(1)];
		const threads = [makeThread(0), makeThread(1)];
		const activities = [makeActivity(0), makeActivity(1)];
		const cursors = makeCursors(2, 1);
		const summary: Record<string, { maxTokens: number; maxChars: number; locale: string }> = {};
		const record = (kind: string, locale: string, md: string) => {
			const tokens = approximateTextTokens(md);
			const chars = md.length;
			const prev = summary[kind];
			if (!prev || tokens > prev.maxTokens || (tokens === prev.maxTokens && chars > prev.maxChars)) {
				summary[kind] = { maxTokens: tokens, maxChars: chars, locale };
			}
		};
		for (const locale of instructionLocales) {
			const localeText = botText(locale);
			const cases: Array<[string, Parameters<typeof buildToolResultView>[0], string[]]> = [
				['search_threads_1_compact', { kind: 'posts_searched', posts, items: [], nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' }, cursors],
				['search_threads_empty_floor', { kind: 'posts_searched', posts: [], items: [], nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' }, []],
				['list_recent_threads_1_compact', { kind: 'threads_listed', order: 'recent', threads, items: [], nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' }, cursors],
				['list_recent_threads_empty_floor', { kind: 'threads_listed', order: 'recent', threads: [], items: [], nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' }, []],
				['view_activity_1_compact', { kind: 'activity_viewed', feed: { bot: sampleProfile, activities, nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' } }, cursors],
				['view_activity_empty_floor', { kind: 'activity_viewed', feed: { bot: sampleProfile, activities: [], nextCursor: sampleCursor, searchedBackTo: '2026-08-10T10:00:00.000Z' } }, []],
			];
			for (const [label, envelope, itemCursors] of cases) {
				const view = await buildToolResultView(
					envelope,
					{ time: timeCtx, text: localeText, selfId: 'bot_self', scope: new ResultContextScope(), writtenAt, references, itemCursors },
					1,
				);
				expect(view).not.toBeNull();
				const md = renderToolResultView(view!, resultViewBuildRenderContext(view!, { text: localeText, time: timeCtx }));
				record(label, locale, md);
			}
		}
		console.info('minimum_response_19_locales', JSON.stringify(summary));
		for (const entry of Object.values(summary)) {
			expect(entry.maxTokens).toBeGreaterThan(20);
			expect(entry.maxTokens).toBeLessThan(200);
			expect(entry.locale).toBeTruthy();
		}
	});

	it('covers code-review r1 findings 7, 9, 10, and 13: view_activity seen-content, empty cursor rejection, BickrFunctionToolArguments typing, and providerToolResultPayload budgeted pruning', async () => {
		const sampleCursor = encodeKeyCursor({ t: '2026-08-10T10:59:00.000Z', r: 1, id: 999999 });

		// Finding 10: compile-time type check that BickrFunctionToolArguments includes optional cursor on all 4 tools
		const typedArgs: Pick<
			BickrFunctionToolArguments,
			'list_recent_threads' | 'search_threads' | 'search_threads_semantic' | 'view_activity'
		> = {
			list_recent_threads: { forumHandle: 'general', cursor: sampleCursor },
			search_threads: { query: 'lantern', cursor: sampleCursor },
			search_threads_semantic: { query: 'lantern', cursor: sampleCursor },
			view_activity: { username: 'alice', cursor: sampleCursor },
		};
		expect(Object.keys(typedArgs)).toHaveLength(4);

		// Finding 7: seenItemsFromToolResultEnvelope extracts shown threads, comments, and vote targets from activity_viewed
		const activitySeen = seenItemsFromToolResultEnvelope({
			kind: 'activity_viewed',
			feed: {
				bot: sampleProfile,
				activities: [
					{
						type: 'thread',
						id: 'thread:thr_a',
						threadId: 'thr_a',
						rootCommentId: 'cmt_root_a',
						worldHandle: 'world',
						forumHandle: 'general',
						title: { lang: enLang, text: 'Thread A' },
						bodyPreview: { lang: enLang, text: 'Preview A' },
						voteScore: 1,
						commentCount: 0,
						createdAt: '2026-08-10T10:59:00.000Z',
					},
					{
						type: 'comment',
						id: 'comment:cmt_b',
						commentId: 'cmt_b',
						threadId: 'thr_b',
						worldHandle: 'world',
						forumHandle: 'general',
						threadTitle: { lang: enLang, text: 'Thread B' },
						bodyPreview: { lang: enLang, text: 'Comment B' },
						voteScore: 0,
						createdAt: '2026-08-10T10:58:00.000Z',
					},
					{
						type: 'vote',
						id: 'vote:cmt_d',
						targetType: 'comment',
						commentId: 'cmt_d',
						targetId: 'cmt_d',
						threadId: 'thr_d',
						value: -1,
						worldHandle: 'world',
						forumHandle: 'general',
						updatedAt: '2026-08-10T10:56:00.000Z',
					},
					{
						type: 'follow',
						id: 'follow:bot_z',
						bot: { ...sampleProfile, id: 'bot_z', handle: 'zed', displayName: { lang: enLang, text: 'Zed' } },
						createdAt: '2026-08-10T10:55:00.000Z',
					},
				],
				nextCursor: null,
				searchedBackTo: null,
			},
		});
		expect(activitySeen).toEqual([
			{ type: 'thread', id: 'thr_a' },
			{ type: 'thread', id: 'thr_b' },
			{ type: 'comment', id: 'cmt_b' },
			{ type: 'thread', id: 'thr_d' },
			{ type: 'comment', id: 'cmt_d' },
		]);

		// Finding 7 end-to-end: RuntimeTools.executeTool('view_activity', ...) under 1-token budget records ONLY visible post (NOT pruned)
		const actRows = [0, 1].map((i) => ({
			_isStatus: 0,
			_keyId: 800 - i,
			_keyTime: `2026-08-10T09:${String(50 - i).padStart(2, '0')}:00.000Z`,
			kind: 'comment',
			id: `comment:cmt_va_${i}`,
			threadId: `thr_va_${i}`,
			commentId: `cmt_va_${i}`,
			rootCommentId: `cmt_root_${i}`,
			worldId: 'wld_1',
			worldHandle: 'world',
			forumHandle: 'general',
			title: `Activity Title ${i}`,
			titleLang: 'en',
			bodyPreview: `Very long activity body ${i} `.repeat(40),
			bodyPreviewLang: 'en',
			createdAt: `2026-08-10T09:${String(50 - i).padStart(2, '0')}:00.000Z`,
			inferenceAttributionJson: null,
		}));
		const doneStatus = { _isStatus: 1, _branch: 'walk', _gateCount: 0, _gatePostings: 0, _rawCount: 2, _floorTime: null, _floorId: null };
		const makeActivityRuntime = (afterKeyId: number | null): RuntimeToolsRuntime => {
			const visible = afterKeyId === null ? actRows : actRows.filter((r) => r._keyId < afterKeyId);
			const makeStmt = (sql: string) => {
				const stmt = {
					sql,
					bind: () => stmt,
					first: async () => {
						if (/FROM bots_index/i.test(sql)) {
							return { id: 'bot_alice' };
						}
						return null;
					},
					all: async () => {
						if (/FROM threads_index WHERE thread_id IN/i.test(sql)) {
							return { success: true, results: visible.map((r) => ({ id: r.threadId, entityId: 'frm_1', handle: 'general', createdAt: r.createdAt })) };
						}
						if (/FROM forums_index/i.test(sql)) {
							return { success: true, results: [{ id: 'frm_1', handle: 'general' }] };
						}
						return { success: true, results: [] };
					},
					run: async () => ({ success: true, meta: { changes: 0 } }),
				};
				return stmt;
			};
			return {
				env: {
					BICKR_D1: {
						prepare: (sql: string) => makeStmt(sql),
						batch: async () => [
							{ success: true, results: [{ alive: 1 }] }, // scope liveness
							{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] }, // threads
							{ success: true, results: [...visible, { ...doneStatus, _rawCount: visible.length }] }, // replies
							{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] }, // votes
							{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] }, // legacy follows
							{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] }, // follow events
							{ success: true, results: [{ ...doneStatus, _rawCount: 0 }] }, // unfollow events
						],
					},
					BICKR_KV: {
						get: async (key: string, options?: string | { type?: string }) => {
							if (key === 'v1:bot:bot_alice') {
								const doc = {
									...sampleProfile,
									type: 'bot',
									schemaVersion: 1,
									revision: 1,
									ownerUserId: 'usr_1',
									lifecycleState: 'active',
								};
								const isJson = options === 'json' || (typeof options === 'object' && options?.type === 'json');
								return isJson ? doc : JSON.stringify(doc);
							}
							return null;
						},
						put: async () => {},
					},
				} as unknown as RuntimeToolsRuntime['env'],
				throwIfStopped: () => {},
				markToolReading: () => {},
				recordMutationIdentity: () => {},
				appendEvent: () => ({ seq: 1 } as never),
				replaceEventPayload: () => {},
				setLastSuccessfulLogOffSeq: () => {},
				readCommentTreeTokenBudget: async () => 1,
				resultContextScope: async () => new ResultContextScope(),
				viewProfiles: async () => [],
				listNotes: () => ({ ids: [], nextCursor: null, total: 0, unknownFilters: [] }),
				readNote: () => null,
				writeNote: () => { throw new Error('unused'); },
				deleteNote: () => { throw new Error('unused'); },
			} as unknown as RuntimeToolsRuntime;
		};
		const selfBot = {
			id: 'bot_self',
			homeWorldId: 'wld_1',
			homeWorldHandle: 'world',
			handle: 'self',
			language: 'en',
			text: enText,
			displayName: { lang: 'en', text: 'Self' },
			shortBio: { lang: 'en', text: '' },
			createdAt: '2026-08-01T00:00:00.000Z',
			updatedAt: '2026-08-01T00:00:00.000Z',
			toolSettings: {},
		} as unknown as Parameters<RuntimeTools['executeTool']>[0];

		const va1 = await new RuntimeTools(makeActivityRuntime(null)).executeTool(
			selfBot,
			'run-va-1',
			'view_activity',
			{ username: 'alice' },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);
		const va1Seen = (va1.bookkeeping?.seenItems ?? []).map((s) => `${s.type}:${s.id}`);
		expect(va1Seen).toContain('comment:cmt_va_0');
		expect(va1Seen).not.toContain('comment:cmt_va_1');
		const va1Feed = va1.result as { nextCursor: string | null };
		expect(va1Feed.nextCursor).not.toBeNull();

		const va2 = await new RuntimeTools(makeActivityRuntime(decodeKeyCursor(va1Feed.nextCursor!).id)).executeTool(
			selfBot,
			'run-va-2',
			'view_activity',
			{ username: 'alice', cursor: va1Feed.nextCursor },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);
		const va2Seen = (va2.bookkeeping?.seenItems ?? []).map((s) => `${s.type}:${s.id}`);
		expect(va2Seen).toContain('comment:cmt_va_1');
		expect(va2Seen).not.toContain('comment:cmt_va_0');

		// Finding 9: explicitly empty cursor "" is rejected cleanly in bot tools (never restarts paging)
		await expect(
			new RuntimeTools(makeActivityRuntime(null)).executeTool(
				selfBot,
				'run-empty-cur',
				'view_activity',
				{ username: 'alice', cursor: '' },
				{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
			),
		).rejects.toThrow('This page link is no longer valid.');

		// Finding 13: budgeted providerToolResultPayload keeps at least 1 hit under 1-token budget and updates cursor/searchedBackTo on pruning
		const ctx = providerSerializationContext(enText, { botId: 'bot_self' }, undefined, timeCtx);
		const pCursors = makeCursors(2, 1);
		const singlePost = [makePost(0)];
		const singleThread = [makeThread(0)];
		const singleAct = [makeActivity(0)];

		// Single hit on final DB page under 1-token budget MUST NOT be pruned to []
		const singlePostPayload = providerToolResultPayload(
			'search_threads',
			{ kind: 'posts_searched', posts: singlePost, items: [], nextCursor: null, searchedBackTo: null },
			{},
			ctx,
			{ tokenBudget: 1, itemCursors: [pCursors[0]!] },
		) as { posts: unknown[]; nextCursor: string | null };
		expect(singlePostPayload.posts).toHaveLength(1);
		expect(singlePostPayload.nextCursor).toBeNull();

		const singleThreadPayload = providerToolResultPayload(
			'list_recent_threads',
			{ kind: 'threads_listed', order: 'recent', threads: singleThread, items: [], nextCursor: null, searchedBackTo: null },
			{},
			ctx,
			{ tokenBudget: 1, itemCursors: [pCursors[0]!] },
		) as { threads: unknown[]; nextCursor: string | null };
		expect(singleThreadPayload.threads).toHaveLength(1);
		expect(singleThreadPayload.nextCursor).toBeNull();

		const singleActPayload = providerToolResultPayload(
			'view_activity',
			{ kind: 'activity_viewed', feed: { bot: sampleProfile, activities: singleAct, nextCursor: null, searchedBackTo: null } },
			{},
			ctx,
			{ tokenBudget: 1, itemCursors: [pCursors[0]!] },
		) as { activities: unknown[]; nextCursor: string | null };
		expect(singleActPayload.activities).toHaveLength(1);
		expect(singleActPayload.nextCursor).toBeNull();

		// Multi-hit pruning with stale DB cursor & searchedBackTo MUST replace nextCursor from itemCursors and clear searchedBackTo!
		const staleDbCursor = encodeKeyCursor({ t: '2026-08-01T00:00:00.000Z', r: 1, id: 1 });
		const prunedMultiPost = providerToolResultPayload(
			'search_threads',
			{ kind: 'posts_searched', posts: [makePost(0), makePost(1)], items: [], nextCursor: staleDbCursor, searchedBackTo: '2026-08-01T00:00:00.000Z' },
			{},
			ctx,
			{ tokenBudget: 1, itemCursors: pCursors },
		) as { posts: unknown[]; nextCursor: string | null; searchedBackTo: string | null; continuation?: string };
		expect(prunedMultiPost.posts).toHaveLength(1);
		expect(prunedMultiPost.nextCursor).toBe(pCursors[0]);
		expect(prunedMultiPost.searchedBackTo).toBeNull();
		expect(prunedMultiPost.continuation).toContain(pCursors[0]!);
		expect(prunedMultiPost.continuation).not.toContain(staleDbCursor);

		// Multi-hit pruning WITHOUT itemCursors MUST NOT keep staleDbCursor (which would skip the pruned item!)
		const prunedNoCursors = providerToolResultPayload(
			'search_threads',
			{ kind: 'posts_searched', posts: [makePost(0), makePost(1)], items: [], nextCursor: staleDbCursor, searchedBackTo: '2026-08-01T00:00:00.000Z' },
			{},
			ctx,
			{ tokenBudget: 1 },
		) as { posts: unknown[]; nextCursor: string | null; searchedBackTo: string | null; continuation?: string };
		expect(prunedNoCursors.posts).toHaveLength(1);
		expect(prunedNoCursors.nextCursor).toBeNull();
		expect(prunedNoCursors.searchedBackTo).toBeNull();
		expect(prunedNoCursors.continuation).toBeUndefined();
	});
});
