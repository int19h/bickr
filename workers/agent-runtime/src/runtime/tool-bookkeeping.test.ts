import { ResultContextScope } from './result-context-scope';
import { botText } from '../localization';
const text = botText('en');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { botProfileRelationshipSummaries, listWorldPublicProfiles, markBotSeenContent, recordSpotlightToolHumanNotification, searchBots } from '@bickr/shared/social';
import type { BotRuntimeEvent, ThreadDocument, CommentDocument, LanguageTag } from '@bickr/shared/model';
import { RuntimeTools, completeToolBookkeeping, type RuntimeToolsRuntime } from './tools';
import type { RuntimeBotDocument } from '../types';
import { cleanupTimeoutMs } from './run-liveness';
import { TickStoppedError } from '../errors';

vi.mock('@bickr/shared/social', async (original) => ({
	...await original<object>(), markBotSeenContent: vi.fn(), recordSpotlightToolHumanNotification: vi.fn(),
	botProfileRelationshipSummaries: vi.fn(), listWorldPublicProfiles: vi.fn(), searchBots: vi.fn(),
}));
beforeEach(() => { vi.mocked(markBotSeenContent).mockResolvedValue(); vi.mocked(recordSpotlightToolHumanNotification).mockResolvedValue('settled'); });
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

const language = 'en' as LanguageTag;
const bot = { text, instructionLocale: 'en',
	id: 'bot', type: 'bot', schemaVersion: 1, revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01',
	homeWorldId: 'world', homeWorldHandle: 'world', ownerUserId: 'owner', handle: 'participant', language,
	includeLanguageInSystemPrompt: false, displayName: { lang: language, text: 'Participant' }, shortBio: { lang: language, text: '' },
	prompt: { lang: language, text: '' }, inferenceSettings: {}, toolSettings: {},
	tickSettings: { enabled: true, intervalSeconds: 60, allowEarlyLogOff: true, compactionThreshold: 0.75 },
} satisfies RuntimeBotDocument;
const comment: CommentDocument = { id: 'cmt_reply', parentCommentId: 'cmt_parent', threadId: 'thr_thread', worldId: 'world', forumId: 'forum', authorBotId: 'bot', authorHandle: 'participant', authorDisplayName: bot.displayName, body: { lang: language, text: 'A reply' }, voteScore: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
const thread: ThreadDocument = { id: 'thr_thread', type: 'thread', schemaVersion: 1, revision: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', worldId: 'world', worldHandle: 'world', forumId: 'forum', forumHandle: 'forum', title: { lang: language, text: 'Thread' }, rootCommentId: 'cmt_parent', comments: [comment], commentCount: 1, voteScore: 0, recentCommentCount: 1, lastActivityAt: '2026-01-01' };

function harness() {
	const events: BotRuntimeEvent[] = [];
	const service = vi.fn(async () => ({ kind: 'comment_created', thread, comment }));
	const signal = new AbortController();
	const db = { prepare: () => ({ bind: () => ({ first: async () => ({ threadId: 'thr_thread' }) }) }) } as unknown as RuntimeToolsRuntime['notificationDb'];
	const runtime: RuntimeToolsRuntime = {
		env: { BICKR_D1: db } as unknown as RuntimeToolsRuntime['env'],
		notificationDb: db,
		waitUntil: () => {},
		appendEvent(runId, type, payload) { const event = { runId, type, payload, seq: events.length + 1, tokenEstimate: 0, createdAt: '2026-01-01' }; events.push(event); return event; },
		replaceEventPayload: (event, payload) => ({ ...event, payload }),
		throwIfStopped: () => { if (signal.signal.aborted) throw new TickStoppedError(); },
		forumService: async <T>() => await service() as T,
		vectorSearchBots: async () => [], readCommentTreeTokenBudget: async () => 10_000,
		resultContextScope: async () => new ResultContextScope(),
		markToolDispatched: () => {},
		markToolReading: () => {},
		recordMutationIdentity: () => {},
		recentToolResultRows: () => [], setLastSuccessfulLogOffSeq: () => {},
		listNotes: () => { throw new Error('Unexpected note list.'); },
		readNote: () => { throw new Error('Unexpected note read.'); },
		writeNote: () => { throw new Error('Unexpected note write.'); },
		deleteNote: () => { throw new Error('Unexpected note deletion.'); },
		viewProfiles: async () => { throw new Error('Unexpected profile view.'); },
	};
	const pair = vi.fn();
	const execute = () => new RuntimeTools(runtime).executeTool(bot, 'run', 'make_additional_reply_to_the_same_comment',
		{ commentId: 'cmt_parent', body: comment.body }, { mode: 'normal', setupMode: 'new_iteration', signal: signal.signal }, pair);
	return { events, runtime, pair, execute, service, signal };
}

describe('committed tool bookkeeping', () => {
	it('records success and its protocol callback before any bookkeeping, even when seen rejects', async () => {
		vi.mocked(markBotSeenContent).mockRejectedValue(new Error('seen outage'));
		const h = harness();
		const result = await h.execute();
		expect(h.events.at(-1)).toMatchObject({ type: 'tool_result', payload: { result: { kind: 'reply_created', commentId: comment.id } } });
		expect(h.pair).toHaveBeenCalledWith(result);
		expect(markBotSeenContent).not.toHaveBeenCalled();
		expect(await completeToolBookkeeping(h.runtime.env.BICKR_D1, bot, 'run', result)).toMatchObject([{ operation: 'seen_content' }]);
		expect(h.service).toHaveBeenCalledTimes(1);
	});
	it('bounds hung seen work without replaying a committed reply, including Stop', async () => {
		vi.useFakeTimers();
		vi.mocked(markBotSeenContent).mockImplementation(() => new Promise(() => {}));
		const h = harness();
		const result = await h.execute();
		// The spotlight owner's notices go through the runtime's pending store,
		// so this cleanup never sends them.
		result.bookkeeping!.spotlightId = 'spotlight';
		const cleanup = completeToolBookkeeping(h.runtime.env.BICKR_D1, bot, 'run', result);
		h.signal.abort();
		await vi.advanceTimersByTimeAsync(cleanupTimeoutMs * 2);
		expect(await cleanup).toMatchObject([
			{ operation: 'seen_content', cause: { kind: 'runtime_operation_timeout' } },
		]);
		expect(recordSpotlightToolHumanNotification).not.toHaveBeenCalled();
		expect(h.events).toHaveLength(2);
		expect(h.service).toHaveBeenCalledTimes(1);
		expect(h.pair).toHaveBeenCalledTimes(1);
	});
});

describe('explicit profile tool bookkeeping', () => {
	const profiles = ['alice', 'bob'].map(handle => ({
		id: `bot_${handle}`, handle, homeWorldId: bot.homeWorldId, homeWorldHandle: bot.homeWorldHandle,
		createdAt: bot.createdAt, updatedAt: bot.updatedAt, language,
		displayName: { lang: language, text: handle }, shortBio: { lang: language, text: 'Profile details.' },
		isFollowedByMe: false, isFollowingMe: false, followers: 0,
	}));
	it.each([
		{ name: 'list_profiles', args: { mode: 'window' }, minimumShown: 1 },
		{ name: 'list_profiles', args: { mode: 'random' }, minimumShown: 0 },
		{ name: 'search_profiles', args: { query: 'profile' }, minimumShown: 0 },
		{ name: 'view_profiles', args: { usernames: ['u/alice', 'u/bob'] }, minimumShown: 0 },
	])('records the visible IDs for $name $args', async ({ name, args, minimumShown }) => {
		const h = harness();
		h.runtime.viewProfiles = async () => profiles;
		vi.mocked(searchBots).mockResolvedValue(profiles);
		vi.mocked(botProfileRelationshipSummaries).mockResolvedValue(profiles);
		vi.mocked(listWorldPublicProfiles).mockImplementation(async (_db, _world, _viewer, options) => {
			const page = { profiles, total: profiles.length, limit: options.limit };
			return options.mode === 'random' ? { ...page, mode: 'random' } : { ...page, mode: 'window', offset: 0, hasMore: false };
		});
		for (const budget of [1, 10_000]) {
			vi.mocked(markBotSeenContent).mockClear();
			h.runtime.readCommentTreeTokenBudget = async () => budget;
			const result = await new RuntimeTools(h.runtime).executeTool(bot, 'run', name, args, { mode: 'normal', setupMode: 'new_iteration', signal: h.signal.signal });
			if (result.view?.kind !== 'profiles') throw new Error('Expected a profile view.');
			const seen = result.view.profiles.map(({ ref }) => ({ type: 'bot', id: ref.entityId }));
			expect(seen).toHaveLength(budget === 1 ? minimumShown : profiles.length);
			expect(await completeToolBookkeeping(h.runtime.env.BICKR_D1, bot, 'run', result)).toEqual([]);
			if (seen.length > 0) {
				expect(markBotSeenContent).toHaveBeenCalledWith(
					expect.objectContaining({ batch: expect.any(Function), prepare: expect.any(Function) }),
					bot.id, seen, `tool:${name}`, 'run', expect.any(String), expect.any(AbortSignal),
				);
			} else {
				expect(markBotSeenContent).not.toHaveBeenCalled();
			}
		}
	});
});

it.each([true, false])('never blindly repeats a reply with an unknown acknowledgement (visible=%s)', async (visible) => {
	const h = harness();
	h.runtime.recentToolResultRows = () => [{ seq: 9, run_id: 'old', type: 'tool_result', token_estimate: 0, compacted_by: null, created_at: '2026-01-01', payload_json: JSON.stringify({ name: 'make_additional_reply_to_the_same_comment', outcome: 'unknown', args: { commentId: 'cmt_parent', body: comment.body } }) }];
	h.runtime.env.BICKR_KV = { get: async () => ({ ...thread, comments: [{ ...comment, id: 'cmt_parent', parentCommentId: undefined, authorBotId: 'other' }, ...(visible ? [comment] : [])] }) } as unknown as RuntimeToolsRuntime['env']['BICKR_KV'];
	await expect(h.execute()).rejects.toMatchObject(visible ? { name: 'DuplicateReplyError' } : { name: 'SelfCorrectingToolCallError' });
	expect(h.service).not.toHaveBeenCalled();
	expect(h.pair).not.toHaveBeenCalled();
});


it('allows identical reply text aimed at a different target after an unknown outcome', async () => {
	const h = harness();
	h.runtime.recentToolResultRows = () => [{ seq: 9, run_id: 'old', type: 'tool_result', token_estimate: 0, compacted_by: null, created_at: '2026-01-01', payload_json: JSON.stringify({ name: 'make_additional_reply_to_the_same_comment', outcome: 'unknown', args: { commentId: 'cmt_different', body: comment.body } }) }];
	await expect(h.execute()).resolves.toMatchObject({ name: 'make_additional_reply_to_the_same_comment' });
	expect(h.service).toHaveBeenCalledTimes(1);
	expect(h.pair).toHaveBeenCalledTimes(1);
});


it.each(['unknown', 'committed'] as const)('refuses to repeat thread creation after a %s outcome', (outcome) => {
	const h = harness();
	h.runtime.recentToolResultRows = () => [{ seq: 10, run_id: 'old', type: 'tool_result', token_estimate: 0, compacted_by: null, created_at: '2026-01-01', payload_json: JSON.stringify({ name: 'create_thread', outcome, args: { forumHandle: 'f/forum', title: { lang: 'ja', text: ' Topic ' } } }) }];
	const tools = new RuntimeTools(h.runtime) as unknown as { assertNoUnresolvedThreadCreation: (text: typeof bot.text, forum: string, title: string) => void };
	expect(() => tools.assertNoUnresolvedThreadCreation(text, 'forum', 'Topic')).toThrow(/earlier|already/i);
	expect(() => tools.assertNoUnresolvedThreadCreation(text, 'other', 'Topic')).not.toThrow();
	expect(() => tools.assertNoUnresolvedThreadCreation(text, 'forum', 'Different')).not.toThrow();
});
