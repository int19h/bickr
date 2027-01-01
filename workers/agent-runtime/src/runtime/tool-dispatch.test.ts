import { unknownToolOutcomeMessage } from './tool-recovery';
import { testResultContext } from './result-render-context.test-support';
import { ResultContextScope } from './result-context-scope';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { botById, RepositoryError } from '@bickr/shared/repository';
import { forumByHandle, botPublicProfilesByHandles, followedBotIdSet, readThread, followBot, unfollowBot } from '@bickr/shared/social';
import { botServiceIssue } from '@bickr/shared/bot-service-issues';
import type { ThreadDocument, BotRuntimeEvent } from '@bickr/shared/model';
import type { RuntimeBotDocument, ChatMessage, ToolCall, RunContext } from '../types';
import { botText } from '../localization';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { RuntimeTools, type RuntimeToolsRuntime } from './tools';
import { RuntimeMessageStore } from './message-store';
import { BotNotesStore, maxNotesPerBot } from './notes';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { TickStoppedError, ToolPreparationError, ToolOutcomeUnknownError } from '../errors';
import { serviceBindingTimeoutMs } from '../constants';
import { mutationIdentity, storedMutationIdentity } from './tool-dispatch';
import { normalizeToolArgs, toolCallForHistory } from './tool-args';

vi.mock('@bickr/shared/repository', async (original) => ({ ...await original<object>(), botById: vi.fn() }));
vi.mock('@bickr/shared/social', async (original) => ({ ...await original<object>(), forumByHandle: vi.fn(), readThread: vi.fn(), botPublicProfilesByHandles: vi.fn(), followedBotIdSet: vi.fn() }));

const text = botText('ja');
const lt = (text: string) => ({ lang: 'en', text });
const bot = { id: 'bot_test', handle: 'actor', language: 'en', text, instructionLocale: 'ja', homeWorldId: 'world', homeWorldHandle: 'world', toolSettings: {}, displayName: { lang: 'en', text: 'Actor' } } as RuntimeBotDocument;
const thread = { id: 'thr_thread', worldId: 'world', worldHandle: 'world', forumId: 'forum', forumHandle: 'forum', title: { lang: 'en', text: 'Title' }, rootCommentId: 'cmt_root', comments: [], commentCount: 0, voteScore: 0 } as unknown as ThreadDocument;
const reasoning = [{ type: 'reasoning.encrypted', data: 'opaque', format: 'anthropic-claude-v1', index: 0 }];
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done; }); return { promise, resolve }; }
let storage: RuntimeTestStorage;
beforeEach(() => {
	storage = createRuntimeTestStorage(); storage.database.exec(runtimeSchema);
	vi.mocked(forumByHandle).mockResolvedValue({ id: 'forum', handle: 'forum' } as Awaited<ReturnType<typeof forumByHandle>>);
	vi.mocked(readThread).mockResolvedValue(thread);
	vi.mocked(botPublicProfilesByHandles).mockResolvedValue([{ ...bot, id: 'bot_target', handle: 'target' }] as Awaited<ReturnType<typeof botPublicProfilesByHandles>>);
	vi.mocked(followedBotIdSet).mockResolvedValue(new Set());
	vi.mocked(botById).mockImplementation(async (_kv, _db, id) => ({ ...bot, id }));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); storage.database.close(); });

function harness(name: string, args: Record<string, unknown>) {
	const signal = new AbortController();
	const call: ToolCall = { id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } };
	const assistant: ChatMessage = { role: 'assistant', content: 'Authored {{opaque}}.', reasoning_details: reasoning, tool_calls: [call] };
	const fetch = vi.fn(async (_request: Request) => new Response(JSON.stringify({ ok: true, data: { thread } }), { headers: { 'content-type': 'application/json' } }));
	const statement = { bind: () => statement, first: vi.fn(async () => ({ threadId: thread.id })), all: vi.fn(async () => ({ results: [] })), run: vi.fn(async () => ({})) };
	const batch = vi.fn(async () => [{ success: true }, { success: true, results: [] }]);
	const env = { BICKR_D1: { prepare: () => statement, batch }, BICKR_KV: {}, FORUM_COORDINATOR_SERVICE: { fetch }, INTERNAL_SERVICE_SECRET: 'test' } as unknown as RuntimeToolsRuntime['env'];
	const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] }, env });
	runtime.setPendingTool(text, 'run', call, args, assistant, null, { id: 'request', eventSeq: 1 });
	const store = new RuntimeMessageStore(storage);
	const notes = new BotNotesStore(storage);
	const events: BotRuntimeEvent[] = [];
	const beforeWrite = () => { if (signal.signal.aborted) throw new TickStoppedError(); runtime.markPendingToolDispatched('run', call.id); };
	const capabilities: RuntimeToolsRuntime = {
		env, notificationDb: env.BICKR_D1, waitUntil: () => {}, throwIfStopped: () => { if (signal.signal.aborted) throw new TickStoppedError(); },
		appendEvent: (runId, type, payload) => { const event = { runId, type, payload, seq: events.length + 1, createdAt: '', tokenEstimate: 0 }; events.push(event); return event; },
		replaceEventPayload: (event, payload) => ({ ...event, payload }),
		forumService: (path, id, body, abort, onDispatch) => runtime.forumService(path, id, body, abort, () => { beforeWrite(); onDispatch?.(); }, undefined, 'run:request:call'),
		markToolDispatched: beforeWrite, markToolReading: () => runtime.markPendingToolReading('run', call.id),
		recordMutationIdentity: (identity) => { if (identity) storage.sql.exec("UPDATE runtime_state SET value_json = json_set(value_json, '$.mutationIdentity', json(?)) WHERE key = 'pending_tool_v3'", JSON.stringify(identity)); },
		readCommentTreeTokenBudget: async () => 10_000, vectorSearchBots: async () => [],
		resultContextScope: async () => new ResultContextScope(),
		recentToolResultRows: () => storage.sql.exec("SELECT * FROM events WHERE type = 'tool_result'").toArray() as ReturnType<RuntimeToolsRuntime['recentToolResultRows']>,
		setLastSuccessfulLogOffSeq: () => {},
		writeNote: (id, content, links) => notes.write(id, content, links, undefined, beforeWrite),
		deleteNote: (id) => notes.delete(text, id, beforeWrite), readNote: (id) => notes.read(text, id, bot.id),
		listNotes: (cursor, limit, links, unknown, includePlan) => notes.list(cursor, limit, links, unknown, includePlan),
		viewProfiles: async () => { throw new Error('Unused.'); },
	};
	const tools = new RuntimeTools(capabilities);
	const execute = (visit: Partial<RunContext> = {}) => tools.executeTool(bot, 'run', name, args, { mode: 'normal', setupMode: 'new_iteration', signal: signal.signal, ...visit }, (result) => store.appendProviderToolResult(testResultContext, { runId: 'run', message: { ...assistant, tool_calls: [toolCallForHistory(call, result)] }, origin: 'provider_response', status: 'complete' }, { runId: 'run', message: { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result.providerResult) }, origin: 'tool_result', status: 'complete' }, null));
	const journal = () => JSON.parse(storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3'").one().value_json);
	const settle = () => { runtime.settlePendingTool({ ...testResultContext, text: bot.text }, 'run'); return String(store.loopMessagesAfter({ ...testResultContext, text: bot.text }, 0).at(-1)?.message.content); };
	return { runtime, capabilities, signal, call, assistant, statement, fetch, execute, journal, settle, store, notes, events };
}

describe('actual preparation and send boundaries', () => {
	it('recovers a pending forum lookup without banning an identical thread', async () => {
		const gate = deferred<Awaited<ReturnType<typeof forumByHandle>>>();
		vi.mocked(forumByHandle).mockReturnValueOnce(gate.promise);
		const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') });
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(forumByHandle).toHaveBeenCalled());
		expect(h.journal().stage).toBe('prepared');
		expect(h.settle()).toBe(text.format('recovery.notDispatched'));
		expect(h.fetch).not.toHaveBeenCalled();
		h.signal.abort(); gate.resolve({ id: 'forum', handle: 'forum' } as Awaited<ReturnType<typeof forumByHandle>>);
		await pending;
		// Real recovery events feed the guard on the next request.
		const next = new RuntimeTools(h.capabilities);
		h.capabilities.throwIfStopped = () => {};
		h.capabilities.forumService = async <T>() => ({ thread }) as T;
		await expect(next.executeTool(bot, 'retry', 'create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') }, { mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal })).resolves.toMatchObject({ name: 'create_thread' });
	});

	const replyCases = [
		{ name: 'reply_to_comment', target: { commentRef: 'c/cmt_root' } },
		{ name: 'reply_to_comment', target: { parentCommentRef: 'c/cmt_root' } },
		{ name: 'reply_to_thread', target: { threadId: 'thr_thread' } },
	];

	it.each(replyCases)('stores the target dispatched by $name with $target', async ({ name, target }) => {
		const h = harness(name, { ...target, body: lt('Reply') });
		const root = {
			id: 'cmt_root', threadId: thread.id, authorBotId: 'bot_other', authorHandle: 'other', body: lt('Root post'),
			createdAt: '2026-12-03T00:00:00.000Z',
		};
		const reply = { ...root, id: 'cmt_created', parentCommentId: root.id, authorBotId: bot.id, body: lt('Reply') };
		const read = { ...thread, comments: [root] } as ThreadDocument;
		vi.mocked(readThread).mockResolvedValue(read);
		const destinations: string[] = [];
		h.capabilities.forumService = async <T>(path: string) => {
			destinations.push(path);
			return { kind: 'comment_created', thread: { ...read, comments: [root, reply] }, comment: reply } as T;
		};
		await h.execute();
		expect(destinations).toEqual(['/threads/thr_thread/runtime-replies']);
		const message = h.store.loopMessagesAfter(testResultContext, 0)[0]!.message;
		expect(JSON.parse(message.tool_calls![0]!.function.arguments)).toEqual({
			commentRef: 'c/cmt_root', body: lt('Reply'),
		});
	});

	it('uses the legacy reply when the older Worker explicitly refuses the new route', async () => {
		const h = harness('reply_to_comment', { commentRef: 'c/cmt_root', body: lt('Reply') });
		const comment = { id: 'cmt_created', parentCommentId: 'cmt_root', threadId: thread.id, authorBotId: bot.id, body: lt('Reply') };
		h.fetch.mockResolvedValueOnce(Response.json({ ok: false, error: 'not_found', message: 'Unsupported route.',
			details: { botIssue: botServiceIssue('issue.service.routeMissing', {}) } }, { status: 404 }));
		h.fetch.mockResolvedValueOnce(Response.json({ ok: true, data: { thread, comment } }));
		await expect(h.execute({ mode: 'spotlight', spotlightId: 'spt_fixture', spotlightActionScope: {
			commentIds: new Set(['cmt_root']), authorBotIds: new Set(), authorHandles: new Set(),
		} })).resolves.toMatchObject({ envelope: { kind: 'comment_created', comment }, bookkeeping: { spotlightId: 'spt_fixture' } });
		expect(h.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
			'/threads/thr_thread/runtime-replies', '/comments/cmt_root/replies',
		]);
	});

	it.each([false, true])('only attributes scoped replies and leaves sender delivery to the new writer (scoped=%s)', async scoped => {
		const h = harness('make_additional_reply_to_the_same_comment', { commentRef: 'c/cmt_root', body: lt('Reply') });
		const comment = { id: 'cmt_created', parentCommentId: 'cmt_root', threadId: thread.id, authorBotId: bot.id, body: lt('Reply') };
		h.fetch.mockResolvedValueOnce(Response.json({ ok: true, data: { kind: 'comment_created', thread, comment } }));
		const result = await h.execute({ mode: 'spotlight', spotlightId: 'spt_fixture', spotlightActionScope: {
			commentIds: new Set([scoped ? 'cmt_root' : 'cmt_other']), authorBotIds: new Set(), authorHandles: new Set(),
		} });
		expect(await h.fetch.mock.calls[0]![0].json()).toEqual({
			version: 1, parentCommentId: 'cmt_root', intent: 'additional', body: lt('Reply'), ...(scoped ? { spotlightId: 'spt_fixture' } : {}),
		});
		expect(result.bookkeeping?.spotlightId).toBeUndefined();
		expect(Boolean(result.spotlightMutation)).toBe(scoped);
		expect(Boolean(result.spotlightTickTerminator)).toBe(!scoped);
	});

	it.each(['lost', 'timeout'] as const)('retries the identical reply after a %s answer', async (failure) => {
		vi.useFakeTimers();
		vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new Uint8Array(32).fill(1).buffer);
		const h = harness('reply_to_comment', { commentRef: 'c/cmt_root', body: lt('Reply') });
		const comment = { id: 'cmt_created', parentCommentId: 'cmt_root', threadId: thread.id, authorBotId: bot.id, body: lt('Reply') };
		if (failure === 'lost') h.fetch.mockRejectedValueOnce(new TypeError('Response lost'));
		else h.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start() {} }), { headers: { 'content-type': 'application/json' } }));
		h.fetch.mockResolvedValueOnce(Response.json({ ok: true, data: { kind: 'comment_created', thread, comment } }));
		const pending = h.execute();
		if (failure === 'timeout') {
			await vi.advanceTimersByTimeAsync(239_999);
			expect(h.fetch).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(h.fetch.mock.calls[0]![0].signal.aborted).toBe(true);
		} else {
			await vi.advanceTimersByTimeAsync(0);
		}
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(pending).resolves.toMatchObject({ envelope: { kind: 'comment_created', comment } });
		expect(h.fetch).toHaveBeenCalledTimes(2);
		const [first, second] = h.fetch.mock.calls.map(([request]) => request);
		expect(second!.url).toBe(first!.url);
		expect([...second!.headers]).toEqual([...first!.headers]);
		expect(await second!.text()).toBe(await first!.text());
		expect(h.store.loopMessagesAfter(testResultContext, 0)).toHaveLength(2);
	});

	it('ends a lost reply inside the watchdog margin when the retry also hangs', async () => {
		vi.useFakeTimers();
		vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new Uint8Array(32).buffer);
		const h = harness('reply_to_comment', { commentRef: 'c/cmt_root', body: lt('Reply') });
		h.fetch.mockImplementation(() => new Promise(() => {}));
		const pending = h.execute().catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(270_000);
		expect(await pending).toBeInstanceOf(ToolOutcomeUnknownError);
		expect(h.fetch).toHaveBeenCalledTimes(2);
		expect(h.fetch.mock.calls[1]![0].signal.aborted).toBe(true);
	});

	it('accepts a delayed reply after the ordinary forum timeout and clips an aged lease', async () => {
		vi.useFakeTimers();
		vi.spyOn(crypto.subtle, 'digest').mockResolvedValue(new Uint8Array(32).buffer);
		const h = harness('reply_to_comment', { commentRef: 'c/cmt_root', body: lt('Reply') });
		const delayed = () => new Promise<Response>(resolve => setTimeout(() => resolve(Response.json({ ok: true, data: 'received' })), 75_000));
		h.fetch.mockImplementation(delayed);
		const send = (path: string, lastProgressAt = Date.now()) => h.runtime.forumService(
			path, bot.id, {}, h.signal.signal, () => {}, undefined, 'run:request:call', lastProgressAt,
		).catch((error: unknown) => error);
		const oldBudget = send('/threads/thr_thread/comments');
		const reply = send('/threads/thr_thread/runtime-replies');
		await vi.advanceTimersByTimeAsync(serviceBindingTimeoutMs);
		expect(await oldBudget).toBeInstanceOf(ToolOutcomeUnknownError);
		expect(h.fetch.mock.calls[0]![0].signal.aborted).toBe(true);
		expect(h.fetch.mock.calls[1]![0].signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(await reply).toBe('received');
		const aged = send('/threads/thr_thread/runtime-replies', Date.now() - 260_000);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await aged).toBeInstanceOf(ToolOutcomeUnknownError);
		expect(h.fetch).toHaveBeenCalledTimes(3);
	});

	it.each(replyCases)('retains the submitted target when $name with $target is interrupted before lookup', ({ name, target }) => {
		const args = { ...target, body: lt('Reply') };
		const h = harness(name, args);
		expect(JSON.parse(h.journal().toolCall.function.arguments)).toEqual(args);
		h.settle();
		const message = h.store.loopMessagesAfter(testResultContext, 0)[0]!.message;
		expect(JSON.parse(message.tool_calls![0]!.function.arguments)).toEqual(args);
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it('bounds the unresolved target even when its submitted value has padding', () => {
		const body = lt('Reply');
		const h = harness('reply_to_thread', { threadId: ' '.repeat(400_000) + 'thr_thread', body, unused: 'x'.repeat(400_000) });
		const projected = { threadId: 'thr_thread', body };
		expect(h.journal().args).toEqual(projected);
		expect(JSON.parse(h.journal().toolCall.function.arguments)).toEqual(projected);
		h.settle();
		expect(JSON.parse(h.store.loopMessagesAfter(testResultContext, 0)[0]!.message.tool_calls![0]!.function.arguments)).toEqual(projected);
	});

	it('keeps note-link lookups before the local transaction and honors Stop', async () => {
		const gate = deferred<{ results: [] }>();
		const h = harness('write_note', { id: 'meeting', content: 'Met u/target.' });
		h.statement.all.mockReturnValueOnce(gate.promise);
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(h.statement.all).toHaveBeenCalled());
		expect(h.journal().stage).toBe('prepared');
		h.signal.abort(); gate.resolve({ results: [] });
		expect(await pending).toBeInstanceOf(TickStoppedError);
		expect(h.settle()).toBe(text.format('recovery.notDispatched'));
		expect(h.notes.read(text, 'meeting', bot.id)).toBeNull();
	});

	it('keeps profile preparation before the first follow write', async () => {
		const gate = deferred<Awaited<ReturnType<typeof botPublicProfilesByHandles>>>();
		vi.mocked(botPublicProfilesByHandles).mockReturnValueOnce(gate.promise);
		const h = harness('follow_profile', { targets: [{ username: 'u/target', reason: lt('Reason') }] });
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(botPublicProfilesByHandles).toHaveBeenCalled()).catch(async () => { throw await pending; });
		expect(h.journal().stage).toBe('prepared');
		expect(h.settle()).toBe(text.format('recovery.notDispatched'));
		h.signal.abort(); gate.resolve([]); await pending;
		expect(h.statement.run).not.toHaveBeenCalled();
	});

	it('recovers an interrupted read without unknown-mutation guidance', async () => {
		const gate = deferred<ThreadDocument>(); vi.mocked(readThread).mockReturnValueOnce(gate.promise);
		const h = harness('read_thread', { threadRef: 't/thr_thread' });
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(readThread).toHaveBeenCalled()).catch(async () => { throw await pending; });
		expect(h.journal().stage).toBe('reading');
		expect(h.settle()).toBe(text.format('recovery.interrupted'));
		h.signal.abort(); gate.resolve(thread); await pending;
	});

	it.each(['create_thread', 'make_additional_reply_to_the_same_comment', 'vote'])('does not send %s when Stop arrives during idempotency hashing', async (name) => {
		const gate = deferred<ArrayBuffer>(); vi.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(gate.promise);
		const args = name === 'create_thread' ? { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') } : name === 'vote' ? { votes: [{ commentRef: 'c/cmt_root', value: 1 }], reason: lt('Reason') } : { commentRef: 'c/cmt_root', body: lt('Reply') };
		const h = harness(name, args);
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(crypto.subtle.digest).toHaveBeenCalled()).catch(async () => { throw await pending; });
		expect(h.journal().stage).toBe('prepared');
		h.signal.abort(); const error = await pending;
		if (name === 'vote') expect(error).toMatchObject({ items: [{ kind: 'not_attempted' }] });
		expect(h.settle()).toBe(text.format('recovery.notDispatched'));
		gate.resolve(new Uint8Array(32).buffer); await Promise.resolve(); await Promise.resolve();
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it('prevents a timed-out hash continuation from marking or sending the next call', async () => {
		vi.useFakeTimers();
		const gate = deferred<ArrayBuffer>(); vi.spyOn(crypto.subtle, 'digest').mockReturnValueOnce(gate.promise);
		const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') });
		const pending = h.execute().catch((error) => error);
		await vi.advanceTimersByTimeAsync(0);
		expect(crypto.subtle.digest).toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(serviceBindingTimeoutMs);
		expect(await pending).toBeInstanceOf(ToolPreparationError);
		h.runtime.setPendingTool(text, 'run', { ...h.call, id: 'next' }, {}, h.assistant, null, { id: 'request', eventSeq: 1 });
		gate.resolve(new Uint8Array(32).buffer); await vi.advanceTimersByTimeAsync(0);
		expect(h.journal()).toMatchObject({ stage: 'prepared', toolCall: { id: 'next' } });
		expect(h.fetch).not.toHaveBeenCalled();
	});

	it('keeps a sent request unknown after a lost response', async () => {
		const gate = deferred<Response>();
		const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') }); h.fetch.mockReturnValueOnce(gate.promise);
		const pending = h.execute().catch((error) => error);
		await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
		expect(h.journal()).toMatchObject({ stage: 'dispatched', mutationIdentity: { kind: 'thread', forumHandle: 'forum', title: 'Title' } });
		h.signal.abort(); expect(await pending).toBeInstanceOf(ToolOutcomeUnknownError);
		expect(h.settle()).toBe(unknownToolOutcomeMessage(text, 'create_thread'));
		gate.resolve(new Response('{}'));
	});

	it('keeps a mutation receipt recorded before a later Stop', async () => {
		const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') });
		await expect(h.execute()).resolves.toMatchObject({ name: 'create_thread', envelope: { kind: 'thread_created', thread: { id: thread.id } } });
		const before = h.store.loopMessagesAfter({ ...testResultContext, text: bot.text }, 0);
		h.signal.abort(); h.runtime.settlePendingTool({ ...testResultContext, text: bot.text }, 'run');
		expect(h.store.loopMessagesAfter({ ...testResultContext, text: bot.text }, 0)).toEqual(before);
		expect(before.at(-1)?.message.content).toContain('t/thr_thread');
		expect(storage.sql.exec("SELECT * FROM runtime_state WHERE key = 'pending_tool_v3'").toArray()).toEqual([]);
	});
});

it('records the same reply identity for model references and internal ids', () => {
	const expected = { kind: 'reply', commentId: 'cmt_root', body: 'Reply' };
	expect(mutationIdentity('reply_to_comment', normalizeToolArgs('reply_to_comment', { commentRef: 'c/cmt_root', body: lt('Reply') }))).toEqual(expected);
	expect(storedMutationIdentity({ name: 'reply_to_comment', args: { commentRef: 'c/cmt_root', body: lt('Reply') }, outcome: 'unknown' })).toEqual(expected);
});

it.each(['follow', 'unfollow'] as const)('builds both %s batch statements before dispatch and classifies rollback, lost response, and post-batch failures', async (action) => {
	const mutation = action === 'follow' ? followBot : unfollowBot;
	const kv = {} as RuntimeToolsRuntime['env']['BICKR_KV'];

	// Phase 1: failed batch (SQLite rollback) -> typed rollback error, not committed.
	const prepared: string[] = [];
	const rollbackCause = new Error('D1_ERROR: constraint failed: SQLITE_CONSTRAINT');
	const rollbackBatch = vi.fn(async () => { throw rollbackCause; });
	let markedRollback = false;
	const rollbackStmt = { bind: () => rollbackStmt };
	const rollbackDb = {
		prepare: (sql: string) => { prepared.push(sql); return rollbackStmt; },
		batch: rollbackBatch,
	} as unknown as RuntimeToolsRuntime['env']['BICKR_D1'];
	await expect(mutation(kv, rollbackDb, bot.id, 'bot_target', undefined, {
		beforeWrite: () => {
			expect(botById).toHaveBeenCalledTimes(2);
			expect(prepared).toHaveLength(2);
			expect(rollbackBatch).not.toHaveBeenCalled();
			markedRollback = true;
		},
	})).rejects.toMatchObject({ details: { followCause: 'batch_rolled_back' }, cause: rollbackCause });
	expect(markedRollback).toBe(true);
	expect(rollbackBatch).toHaveBeenCalledTimes(1);

	// Phase 1b: documented D1 pre-execution refusals -> same typed non-commit cause.
	for (const message of [
		'D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.',
		'D1 DB is overloaded. Too many requests queued.',
	]) {
		const refusalCause = new Error(message);
		const refusalDb = {
			prepare: () => rollbackStmt,
			batch: vi.fn(async () => { throw refusalCause; }),
		} as unknown as RuntimeToolsRuntime['env']['BICKR_D1'];
		await expect(mutation(kv, refusalDb, bot.id, 'bot_target')).rejects.toMatchObject({
			details: { followCause: 'batch_rolled_back' },
			cause: refusalCause,
		});
	}

	// Phase 2: lost response during batch -> rethrown as unknown (neither rollback nor committed).
	const lostCause = new Error('connection lost');
	const lostBatch = vi.fn(async () => { throw lostCause; });
	const lostDb = {
		prepare: () => rollbackStmt,
		batch: lostBatch,
	} as unknown as RuntimeToolsRuntime['env']['BICKR_D1'];
	await expect(mutation(kv, lostDb, bot.id, 'bot_target')).rejects.toBe(lostCause);

	// Phase 3: notification failure after successful batch -> committed error receipt.
	const notifyCause = new RepositoryError('not_found', 'Notification lookup failed', 404, { botIssue: botServiceIssue('issue.service.participantMissing', {}) });
	let phase3BatchCalls = 0;
	const okBatch = vi.fn(async () => {
		phase3BatchCalls += 1;
		if (phase3BatchCalls === 1) return [{ success: true }, { success: true, results: [{ activityId: 'act_committed' }] }];
		throw notifyCause;
	});
	const notifyStmt = {
		bind: () => notifyStmt,
		first: async () => { throw notifyCause; },
		all: async () => { throw notifyCause; },
		run: async () => { throw notifyCause; },
	};
	const notifyDb = {
		prepare: () => notifyStmt,
		batch: okBatch,
	} as unknown as RuntimeToolsRuntime['env']['BICKR_D1'];
	await expect(mutation(kv, notifyDb, bot.id, 'bot_target')).rejects.toMatchObject({
		details: { botIssue: { key: 'issue.service.mutationReceiptUnavailable' } },
		cause: notifyCause,
	});
	expect(okBatch).toHaveBeenCalled();
});

it('rolls back the note journal marker with a failed local transaction', () => {
	const h = harness('write_note', { id: 'meeting', content: 'Body' });
	storage.database.exec("CREATE TRIGGER fail_note BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'note write failed'); END");
	expect(() => h.capabilities.writeNote('meeting', 'Body', [])).toThrow('note write failed');
	expect(h.journal().stage).toBe('prepared');
	expect(h.notes.read(text, 'meeting', bot.id)).toBeNull();
});

it.each(['write', 'delete'] as const)('leaves a known note %s refusal before dispatch', (action) => {
	const h = harness(action === 'write' ? 'write_note' : 'delete_note', {});
	if (action === 'write') {
		for (let i = 0; i < maxNotesPerBot; i++) h.notes.write(`note-${i}`, 'Body', []);
		expect(() => h.capabilities.writeNote('overflow', 'Body', [])).toThrow();
	} else expect(h.capabilities.deleteNote('missing')).toEqual({ kind: 'not_found' });
	expect(h.journal().stage).toBe('prepared');
});

it.each(['Reply', ' Reply\n'])('blocks the model-shaped reply %j only after the request was sent', async (body) => {
	const gate = deferred<Response>();
	const args = { commentRef: 'c/cmt_root', body: lt(body) };
	const h = harness('make_additional_reply_to_the_same_comment', args); h.fetch.mockReturnValueOnce(gate.promise);
	const pending = h.execute().catch((error) => error);
	await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
	expect(h.journal()).toMatchObject({ stage: 'dispatched', mutationIdentity: { kind: 'reply', commentId: 'cmt_root', body: 'Reply' } });
	h.signal.abort(); await pending; h.settle(); gate.resolve(new Response('{}'));
	h.capabilities.throwIfStopped = () => {};
	await expect(new RuntimeTools(h.capabilities).executeTool(bot, 'retry', 'make_additional_reply_to_the_same_comment', args, { mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal })).rejects.toMatchObject({ name: 'SelfCorrectingToolCallError' });
	expect(h.fetch).toHaveBeenCalledTimes(1);
});

it('keeps the journal and both message rows when recovery event persistence fails', () => {
	const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') });
	const broadcast = vi.fn(); h.runtime.broadcast = broadcast;
	storage.database.exec("CREATE TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event write failed'); END");
	expect(() => h.settle()).toThrow('event write failed');
	expect(h.journal().stage).toBe('prepared');
	expect(h.store.loopMessagesAfter({ ...testResultContext, text: bot.text }, 0)).toEqual([]);
	expect(storage.sql.exec('SELECT * FROM loop_message_logs').toArray()).toEqual([]);
	expect(broadcast).not.toHaveBeenCalled();
});

it.each(['prepared', 'reading', 'dispatched'] as const)('uses a captured %s journal for live interruption and leaves siblings unsent', (stage) => {
	const h = harness('create_thread', { forumHandle: 'f/forum', title: lt('Title'), body: lt('Body') });
	if (stage === 'reading') h.runtime.markPendingToolReading('run', h.call.id);
	if (stage === 'dispatched') h.runtime.markPendingToolDispatched('run', h.call.id);
	const sibling: ToolCall = { id: 'sibling', type: 'function', function: { name: 'read_note', arguments: '{"id":"PLAN"}' } };
	let group: number | null = null;
	// The sibling is paired first to prove that the journal delete cannot lose
	// the active call's language or phase.
	h.runtime.appendInterruptedToolMessages(testResultContext, botText('en'), 'run', [sibling, h.call], new Set([sibling.id, h.call.id]), (call: ToolCall, message: ChatMessage, _content: string, commit: () => void) => {
		group = h.store.appendProviderToolResult(testResultContext, { runId: 'run', message: { ...h.assistant, tool_calls: [call] }, origin: 'provider_response', status: 'interrupted' }, { runId: 'run', message, origin: 'tool_failure', status: 'interrupted' }, group, commit).seq;
	});
	const messages = h.store.loopMessagesAfter({ ...testResultContext, text: bot.text }, 0).map((row) => row.message);
	expect(messages.map((message) => message.role)).toEqual(['assistant', 'tool', 'tool']);
	expect(messages[0]?.reasoning_details).toEqual(reasoning);
	expect(messages[1]?.content).toBe(text.format('recovery.notDispatched'));
	const active = messages[2]?.content;
	expect(active).toBe(stage === 'dispatched' ? unknownToolOutcomeMessage(text, 'create_thread') : text.format(stage === 'prepared' ? 'recovery.notDispatched' : 'recovery.interrupted'));
	const outcomes = storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM events ORDER BY seq').toArray().map((row) => JSON.parse(row.payload_json).outcome);
	expect(outcomes).toEqual(['not_dispatched', stage === 'dispatched' ? 'unknown' : stage === 'reading' ? 'interrupted' : 'not_dispatched']);
	expect(storage.sql.exec("SELECT * FROM runtime_state WHERE key = 'pending_tool_v3'").toArray()).toEqual([]);
});

it('keeps the first internal follow profile lookup before dispatch', async () => {
	const gate = deferred<Awaited<ReturnType<typeof botById>>>(); vi.mocked(botById).mockReturnValueOnce(gate.promise);
	const h = harness('follow_profile', { targets: [{ username: 'u/target', reason: lt('Reason') }] });
	h.statement.first.mockResolvedValue(null as unknown as { threadId: string });
	const pending = h.execute().catch((error) => error);
	await vi.waitFor(() => expect(botById).toHaveBeenCalled());
	expect(h.journal().stage).toBe('prepared');
	expect(h.settle()).toBe(text.format('recovery.notDispatched'));
	h.signal.abort(); gate.resolve(bot); await pending;
	expect(h.statement.run).not.toHaveBeenCalled();
});

it('keeps an internal follow lookup refusal typed before dispatch', async () => {
	vi.mocked(botById).mockRejectedValueOnce(new RepositoryError('not_found', 'Profile disappeared.', 404, { botIssue: botServiceIssue('issue.service.participantMissing', {}) }));
	const h = harness('follow_profile', { targets: [{ username: 'u/target', reason: lt('Reason') }] });
	const error = await h.execute().catch((error) => error);
	expect(error).toMatchObject({ items: [{ kind: 'refused', error: { details: { botIssue: { key: 'issue.service.participantMissing' } } } }] });
	expect(h.journal().stage).toBe('prepared');
	expect(h.statement.run).not.toHaveBeenCalled();
});

it('uses the real runtime wiring to persist the exact request identity before sending', async () => {
	const args = { commentRef: 'c/cmt_root', body: lt(' Reply\n') };
	const h = harness('make_additional_reply_to_the_same_comment', args);
	const gate = deferred<Response>(); h.fetch.mockReturnValueOnce(gate.promise);
	Object.assign(h.runtime, {
		liveness: { progress: () => {}, read: () => null },
		readCommentTreeTokenBudget: async () => 10_000,
		resultContextScope: async () => new ResultContextScope(),
	});
	const pending = h.runtime.executeTool(bot, 'run', h.call.function.name, args, { mode: 'normal', setupMode: 'new_iteration', signal: h.signal.signal, toolCallId: h.call.id, toolInvocationId: 'run:request:call' }).catch((error: unknown) => error);
	await vi.waitFor(() => expect(h.fetch).toHaveBeenCalled());
	expect(h.journal()).toMatchObject({ stage: 'dispatched', instructionLocale: 'ja', toolCall: { id: 'call' }, mutationIdentity: { kind: 'reply', commentId: 'cmt_root', body: 'Reply' } });
	h.signal.abort(); expect(await pending).toBeInstanceOf(ToolOutcomeUnknownError);
	h.settle(); gate.resolve(new Response('{}'));
	const event = storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'tool_result' ORDER BY seq DESC LIMIT 1").one();
	expect(JSON.parse(event.payload_json)).toMatchObject({ outcome: 'unknown', mutationIdentity: { kind: 'reply', commentId: 'cmt_root', body: 'Reply' } });
});
