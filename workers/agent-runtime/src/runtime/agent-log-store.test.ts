import type { ChatMessage, ProviderResponse, RuntimeBotDocument } from '../types';
import { ProviderCompactionOutputLimitError, ProviderResponseInterruptedError } from '../errors';
import { reasoningTextFromDetails } from '../provider/reasoning-stream';
import type { AgentLogStreamDelta } from '@bickr/shared/model';
import { attachToolResultView } from './result-messages';
import { resultViewBase, type ToolResultView } from './tool-result-views';
import { hydrateResultFacets } from './result-context-scope';
import { resultHandleKey } from './result-handles';
import { withRunExecution, settleOutsideExecution } from './execution-scope';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentLogAuthor, type AgentLogSource, type BotLoopMessageOrigin } from '@bickr/shared/model';
import { readLogAttemptOutcome } from './agent-log-codecs';
import { AgentLogStore, agentLogFailure, agentLogDeltaDepthLimit } from './agent-log-store';
import { RuntimeMessageStore } from './message-store';
import { RuntimeEventsStore } from './events';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { botText } from '../localization';
import { ProviderRequestError, ProviderStructuredOutputValidationError } from '../errors';

let storage: RuntimeTestStorage;
let store: AgentLogStore;
let messages: RuntimeMessageStore;
beforeEach(() => { storage = createRuntimeTestStorage(); storage.database.exec(runtimeSchema); store = new AgentLogStore(storage); messages = new RuntimeMessageStore(storage); });
afterEach(() => { storage.database.close(); vi.restoreAllMocks(); });
const response = { content: 'Reply', reasoning: '', reasoningDetails: [], toolCalls: [] };
function request(eventSeq = 1) { return store.begin({ runId: 'run', eventSeq, purpose: 'loop' }); }
function append() { return messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Reply' }, 'provider_response', 'complete', { streamSeq: 1 }); }

describe('agent log storage', () => {
	it('projects a bounded rejected body only through the owner’s attempt detail', async () => {
		const id = request();
		const failure = {
			kind: 'validation' as const, issue: 'shorter', message: 'The summary was too long.',
			credential: 'fixture-key', ownerData: 'other-owner-data',
			rejectedResponse: { kind: 'body' as const, text: 'x'.repeat(63_999) + '😀tail', truncated: false,
				headers: { authorization: 'fixture-header' }, ownerData: 'other-owner-data' },
		};
		const rejected = store.startAttempt(id, '{}');
		store.settle(rejected, failure);
		store.settle(store.startAttempt(id, '{}'), { kind: 'success', response: 'Reply' });
		store.finish(id, 'succeeded');
		append();
		const sessionId = store.startSession('run', { kind: 'admission' });
		store.settleSession(sessionId, { kind: 'failed', error: failure });

		const env = { BICKR_D1: { prepare: () => ({ bind: () => ({ first: async () => ({ ownerUserId: 'owner' }) }) }) } };
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage }, agentLogs: store, env });
		const url = new URL(`https://internal/bots/participant/requests/${id}`);
		const read = (userId: string) => runtime.handleRuntimeReadRequest(new Request(url, { headers: { 'x-bickr-user-id': userId } }), url, 'participant');
		await expect(read('other-owner')).rejects.toMatchObject({ status: 403 });
		const detail = (await (await read('owner')).json()).data.request;
		expect(detail.attempts[0].outcome).toEqual({ kind: 'validation', issue: 'shorter', message: failure.message,
			rejectedResponse: { kind: 'body', text: 'x'.repeat(63_999), truncated: true } });
		expect(detail.attempts[1].outcome).toEqual({ kind: 'success', response: 'Reply' });
		expect(JSON.stringify(detail)).not.toMatch(/fixture-key|fixture-header|other-owner-data/);
		expect(readLogAttemptOutcome(JSON.stringify(failure))).toEqual(detail.attempts[0].outcome);
		const sql = vi.spyOn(storage.sql, 'exec');
		expect(store.summary(id)).toEqual({ count: 2, failures: [{ attemptId: rejected,
			outcome: { kind: 'validation', issue: 'shorter', message: failure.message },
		}] });
		expect(sql.mock.calls.some(([query]) => query.includes('inference_body_chunks'))).toBe(false);
		expect(JSON.stringify(store.entries([], null))).not.toContain('rejectedResponse');
		expect(store.session(sessionId).outcome).toEqual({ kind: 'failed', error: {
			kind: 'validation', issue: 'shorter', message: failure.message,
		} });
		store.clear();
		expect(storage.sql.exec("SELECT text FROM inference_body_chunks WHERE kind = 'outcome'").toArray()).toEqual([]);
	});

	it('stores the exact outgoing body before fetch resolves and returns partial text through the endpoint', async () => {
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		let sent = '';
		const ref = { kind: 'participant' as const, entityId: 'actor', handle: 'before-rename' };
		const view: ToolResultView = { ...resultViewBase(botText('en')), kind: 'profiles', source: 'view', facets: [{ entityId: 'actor', facet: 'profile_bio', state: 'known', fingerprint: 'same' }], profiles: [{ ref, bio: 0, isFollowedByMe: false, isFollowingMe: false, followers: 0 }] };
		messages.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', tool_calls: [{ id: 'profile-call', type: 'function', function: { name: 'view_profiles', arguments: '{}' } }] }, 'provider_response');
		const toolRow = messages.appendLoopMessage(testResultContext, 'earlier', attachToolResultView({ role: 'tool', tool_call_id: 'profile-call', content: '' }, view), 'tool_result');
		const history = messages.loopMessagesAfter(testResultContext, 0).map(row => row.message);
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, agentLogs: store, env: {}, renewProgressLease: vi.fn(), throwIfStopped: vi.fn(),
			requireOwnerOrInternal: vi.fn(), recordProviderTokenCalibrationSampleFromError: vi.fn(),
			fetchProviderResponse: vi.fn(async (_settings, _endpoint, body: string) => { sent = body; await gate; return new ReadableStream(); }),
			consumeProviderResponse: vi.fn(async () => response),
		});
		const pending = runtime.callProvider({ text: botText('en'), model: 'test', baseUrl: 'https://example.test/v1' }, history, [], 'run', 1, new AbortController().signal, 'participant', undefined, '2026-10-24');
		await vi.waitFor(() => expect(sent).not.toBe(''));
		const id = store.byEvent('run', 1)!.id;
		expect(store.request(id).attempts[0]?.body).toBe(sent);
		store.partial('run', 1, { kind: 'content', text: 'Par' });
		store.partial('run', 1, { kind: 'content', text: 'tial' });
		const url = new URL(`https://internal/bots/participant/requests/${id}`);
		const details = await runtime.handleRuntimeReadRequest(new Request(url), url, 'participant');
		expect((await details.json()).data.request.attempts[0]).toMatchObject({ body: sent, partialResponse: JSON.stringify({ content: 'Partial', reasoning: '', reasoningParts: [], toolCalls: [] }) });
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', requestId: id }]);
		release();
		await pending;
		const row = append();
		expect(hydrateResultFacets([{ entityId: 'actor', facet: 'profile_bio', state: 'shown', fingerprint: 'same', value: 'The hydrated biography.' }], [view.facets])).toBe(1);
		storage.sql.exec('UPDATE loop_messages SET tool_result_view_json = ? WHERE seq = ?', JSON.stringify(view), toolRow.seq);
		const changedContext = { ...testResultContext, handles: new Map([[resultHandleKey(ref), { kind: 'current' as const, handle: 'after-rename' }]]) };
		const rendered = messages.loopMessagesPage(changedContext, { page: 1 }).messages.find(message => message.seq === toolRow.seq)?.message.content;
		expect(rendered).toContain('after-rename');
		expect(rendered).toContain('The hydrated biography.');
		expect(sent).toContain('before-rename');
		expect(sent).not.toContain('The hydrated biography.');
		expect(store.requestForMessage(row.seq)?.attempts[0]?.body).toBe(sent);
	});

	it('returns one response entry for two provider errors and one success', () => {
		const id = request();
		for (let index = 0; index < 3; index++) {
			const attempt = store.startAttempt(id, JSON.stringify({ messages: [], attempt: index }));
			store.settle(attempt, index < 2 ? { kind: 'provider_error', status: 503, errorType: 'unavailable', message: 'Unavailable.' } : { kind: 'success', response: 'Reply' });
		}
		store.finish(id, 'succeeded');
		const row = append();
		expect(store.entries([row], null)).toMatchObject([{ kind: 'message', requestId: id, attempts: { count: 3, failures: [{ outcome: { kind: 'provider_error' } }, { outcome: { kind: 'provider_error' } }] } }]);
	});

	it('reads both writer identities from the latest attempt with one indexed query for a long history', () => {
		const id = request();
		const failed = store.startAttempt(id, '{"messages":[]}');
		store.recordAttribution(failed, {
			model: 'meta/muse-spark-1.2', parameters: {},
			source: { botId: 'bot', worldHandle: 'world', botHandle: 'alice', runId: 'run', requestSeq: 1 },
		});
		store.settle(failed, { kind: 'provider_error', status: 503, errorType: 'unavailable', message: 'Unavailable.' });
		const succeeded = store.startAttempt(id, '{"messages":[]}');
		store.recordAttribution(succeeded, {
			model: 'meta/muse-ember-1.1', parameters: {},
			source: { botId: 'bot', worldHandle: 'world', botHandle: 'alice', runId: 'run', requestSeq: 1 },
		});
		storage.sql.exec(
			`INSERT INTO provider_usage (run_id, request_seq, requested_model, response_model, model, context_window_tokens, provider_base_url, prompt_tokens, completion_tokens, total_tokens, usage_json, created_at)
			 VALUES ('run', 1, 'meta/muse-ember-1.1', 'meta/muse-ember-1.1-20261216', 'meta/muse-ember-1.1-20261216', 10000, 'https://openrouter.ai/api/v1', 10, 2, 12, '{}', '2026-12-16')`,
		);
		storage.sql.exec('UPDATE inference_attempts SET usage_id = (SELECT id FROM provider_usage WHERE request_seq = 1) WHERE id = ?', succeeded);
		store.settle(succeeded, { kind: 'success', response: 'Reply' });
		store.finish(id, 'succeeded');
		const row = append();
		const legacy = Array.from({ length: 300 }, (_, index) => messages.appendLoopMessage(testResultContext, 'run', { role: 'user', content: `Legacy ${index}` }, 'input').seq);
		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		vi.spyOn(storage.sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec);

		const writers = store.reasoningWritersForMessages([...legacy, row.seq]);

		expect(writers.get(row.seq)).toEqual({ kind: 'known', requestedModel: 'meta/muse-ember-1.1', responseModel: 'meta/muse-ember-1.1-20261216' });
		expect(legacy.every(seq => writers.get(seq)?.kind === 'unknown')).toBe(true);
		const writerQueries = queries.filter(query => query.includes('json_extract(a.attribution_json'));
		expect(writerQueries).toHaveLength(1);
		expect(queries.filter(query => query.includes('inference_body_chunks'))).toHaveLength(0);
		const plan = storage.sql.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${writerQueries[0]}`, JSON.stringify([...legacy, row.seq])).toArray().map(row => row.detail);
		expect(plan.join('\n')).toContain('SEARCH m USING INTEGER PRIMARY KEY');
		expect(plan.join('\n')).toContain('SEARCH a USING INTEGER PRIMARY KEY');
		expect(plan.join('\n')).toContain('SEARCH u USING INTEGER PRIMARY KEY');
		expect(plan.join('\n')).toContain('inference_attempts_request');
	});

	it('returns a failed notice and hides invalid output covered by its retry', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{"messages":[]}');
		store.settle(attempt, { kind: 'dropped_invalid_output', droppedCalls: [{ id: 'call', name: 'action', reason: 'invalid_arguments_json', argumentsPreview: '{' }] });
		const dropped = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Invalid' }, 'dropped_provider_response', 'invalid', { streamSeq: 1 });
		store.begin({ runId: 'run', eventSeq: 2, purpose: 'loop', existingId: id });
		const retry = store.startAttempt(id, '{"messages":[{"role":"assistant","content":"Correction"}]}');
		store.settle(retry, { kind: 'timeout' });
		store.finish(id, 'failed');
		expect(store.entries([dropped], null)).toMatchObject([{ kind: 'notice', notice: { kind: 'request_failed', requestId: id, attempts: { count: 2 } } }]);
	});

	it('keeps split requests in one compaction session and retains validation issues', () => {
		const sessionId = store.startSession('run', { kind: 'manual' });
		for (let seq = 1; seq <= 2; seq++) {
			const id = store.begin({ runId: 'run', eventSeq: seq, purpose: 'compaction', sessionId });
			const attempt = store.startAttempt(id, JSON.stringify({ batch: seq }));
			store.settle(attempt, seq === 1 ? { kind: 'provider_error', status: 400, errorType: 'output_limit', message: 'Output limit.' } : { kind: 'success', response: 'Summary' });
			store.finish(id, seq === 1 ? 'failed' : 'succeeded');
		}
		const issue = agentLogFailure(new ProviderStructuredOutputValidationError(botText('en'), 'compaction', { message: 'Invalid', ownerMessage: 'Invalid' } as never, { validationIssue: 'transcript_like_compaction' }));
		store.settleSession(sessionId, { kind: 'failed', error: issue });
		expect(store.session(sessionId)).toMatchObject({ requests: [{ state: 'failed' }, { state: 'succeeded' }], outcome: { kind: 'failed', error: { kind: 'validation', issue: 'transcript_like_compaction' } } });
	});

	it('assigns every origin and each synthetic source without reading the text', () => {
		const expected: Record<BotLoopMessageOrigin, string> = { input: 'bickr_report', injection: 'owner_injection', reminder: 'reminder', synthetic_context: 'legacy_synthetic', provider_response: 'model', dropped_provider_response: 'bickr_report', self_correction: 'self_correction', tool_result: 'bickr_report', tool_failure: 'bickr_report', runtime_error: 'bickr_report', compaction: 'compaction_summary', legacy_migration: 'legacy_summary', local_simulation: 'local_simulation' };
		for (const [origin, author] of Object.entries(expected)) expect(agentLogAuthor(origin as BotLoopMessageOrigin, 'assistant')).toEqual({ kind: author });
		for (const source of ['recurring_prompt', 'spotlight_focus', 'notification_thought', 'synthetic_tool_call'] satisfies AgentLogSource[]) {
			const row = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Same text' }, 'synthetic_context', 'complete', { source });
			expect(store.entries([row], null)).toMatchObject([{ author: { kind: source } }]);
		}
		expect(agentLogAuthor('synthetic_context', 'tool')).toEqual({ kind: 'tool_result', synthetic: true });
		expect(agentLogAuthor('tool_failure', 'tool')).toEqual({ kind: 'tool_result', synthetic: false });
	});

	it('moves exact legacy logs once and leaves messages-only submissions to expire', () => {
		const row = append();
		const body = JSON.stringify({ messages: [{ role: 'user', content: 'Original' }], tools: [] });
		messages.recordLoopMessageLog(row.seq, 'provider_request', body);
		messages.recordLoopMessageLog(row.seq, 'provider_response', 'Reply');
		storage.sql.exec("UPDATE loop_messages SET author_json = NULL WHERE seq = ?", row.seq);
		store.migrate(messages);
		store.migrate(messages);
		expect(store.requestForMessage(row.seq)?.attempts.map(attempt => attempt.body)).toEqual([body]);
		expect(storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_message_logs WHERE kind = 'provider_request'").one().n).toBe(0);
	});

	it('exempts the newest three pages and drops older request bodies after seven days without losing a retained delta', () => {
		const old = '2026-09-01';
		const ids: string[] = [];
		for (let seq = 1; seq <= 4; seq++) {
			const id = store.begin({ runId: 'run', eventSeq: seq, purpose: 'loop', createdAt: old }); ids.push(id);
			const attempt = store.startAttempt(id, 'A'.repeat(500) + seq);
			store.settle(attempt, { kind: 'validation', issue: null, message: 'Failed',
				rejectedResponse: { kind: 'body', text: `rejected page ${seq}`, truncated: false } });
			store.finish(id, 'failed');
			const row = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Reply' }, 'provider_response', 'complete', { streamSeq: seq });
			storage.sql.exec('UPDATE loop_messages SET created_at = ? WHERE seq = ?', old, row.seq);
			if (seq < 4) {
				const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Summary' }, 'compaction');
				storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE compacted_by IS NULL AND seq != ?', summary.seq, summary.seq);
			}
		}
		store.prune(messages, new Date('2026-10-24'));
		expect(() => store.request(ids[0]!)).toThrow('not retained');
		for (const id of ids.slice(1)) expect(store.request(id).attempts[0]).toMatchObject({
			body: expect.stringMatching(/^A{500}[234]$/), outcome: { rejectedResponse: { text: expect.stringMatching(/^rejected page [234]$/) } },
		});
		expect(storage.sql.exec("SELECT text FROM inference_body_chunks WHERE kind = 'outcome' AND text LIKE '%rejected page 1%'").toArray()).toEqual([]);
		const result = messages.pruneExpiredLoopMessages({ now: new Date('2026-10-24') });
		expect(result.deletedMessages).toBe(1);
	});

	it('expires old skipped sessions outside the newest three pages', () => {
		const old = '2026-09-01T00:00:00.000Z';
		const recent = '2026-10-20T00:00:00.000Z';
		function skip(createdAt: string) {
			const id = store.startSession('run', { kind: 'admission' });
			store.settleSession(id, { kind: 'skipped' });
			storage.sql.exec('UPDATE compaction_sessions SET created_at = ? WHERE id = ?', createdAt, id);
			return id;
		}
		const unanchored = skip(old);
		const removed: string[] = [unanchored];
		let protectedOld = '';
		let recentOnOldPage = '';
		for (let page = 1; page <= 4; page++) {
			append();
			if (page === 1) {
				removed.push(skip(old));
				recentOnOldPage = skip(recent);
			}
			if (page === 3) protectedOld = skip(old);
			if (page < 4) {
				const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Summary' }, 'compaction');
				storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE compacted_by IS NULL AND seq != ?', summary.seq, summary.seq);
			}
		}
		expect(messages.loopMessagePageIndex().descriptors).toHaveLength(4);
		store.prune(messages, new Date('2026-10-24'));
		for (const id of removed) expect(() => store.session(id)).toThrow('not retained');
		expect(store.session(protectedOld).outcome).toEqual({ kind: 'skipped' });
		expect(store.session(recentOnOldPage).outcome).toEqual({ kind: 'skipped' });
	});

	it('keeps a completed compaction and its request counts on the archive after the old anchor is pruned', () => {
		const anchor = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Old anchor' }, 'provider_response');
		const sibling = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Retained sibling' }, 'provider_response');
		const failedId = store.begin({ runId: 'failed-run', eventSeq: 1, purpose: 'loop' });
		storage.sql.exec('UPDATE inference_requests SET anchor_seq = ? WHERE id = ?', anchor.seq, failedId);
		store.settle(store.startAttempt(failedId, '{}'), { kind: 'timeout' });
		store.finish(failedId, 'failed');
		const sessionId = store.startSession('run', { kind: 'manual' });
		const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'First summary' }, 'compaction');
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq IN (?, ?)', summary.seq, anchor.seq, sibling.seq);
		storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', sessionId, summary.seq);
		for (let eventSeq = 1; eventSeq <= 2; eventSeq++) {
			const id = store.begin({ runId: 'run', eventSeq, purpose: 'compaction', sessionId });
			store.settle(store.startAttempt(id, '{}'), { kind: 'success', response: 'Summary' });
			store.finish(id, 'succeeded');
		}
		store.settleSession(sessionId, { kind: 'succeeded', summarySeq: summary.seq });
		for (let page = 0; page < 2; page++) {
			const newer = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Newer summary' }, 'compaction');
			storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE compacted_by IS NULL AND seq != ?', newer.seq, newer.seq);
		}
		expect(messages.loopMessagePageIndex().descriptors).toHaveLength(4);
		const notice = { kind: 'compaction_started', sessionId, createdAt: store.session(sessionId).createdAt, requestCount: 2, attemptCount: 2 };
		expect(store.entries([], summary.seq)).toMatchObject([{ notice: { kind: 'request_failed', requestId: failedId } }, { notice }]);
		expect(store.entries([], null)).toEqual([]);
		storage.sql.exec('UPDATE loop_messages SET created_at = ? WHERE seq = ?', '2026-09-01T00:00:00.000Z', anchor.seq);

		expect(messages.pruneExpiredLoopMessages({ now: new Date('2026-10-24') }).deletedMessages).toBe(1);

		expect(messages.loopMessageRow(anchor.seq)).toBeUndefined();
		expect(messages.loopMessageRow(sibling.seq)).toBeDefined();
		expect(store.entries([], summary.seq)).toMatchObject([{ notice: { kind: 'request_failed', requestId: failedId } }, { notice }]);
		expect(store.entries([], null)).toEqual([]);
		expect(store.request(failedId).state).toBe('failed');
		expect(storage.sql.exec<{ anchor_seq: number }>('SELECT anchor_seq FROM inference_requests WHERE id = ?', failedId).one().anchor_seq).toBe(sibling.seq);
	});

	it('uses explicit null anchors for the newest page and prunes null-anchored failures', () => {
		const requestId = request();
		const attempt = store.startAttempt(requestId, '{}');
		store.settle(attempt, { kind: 'provider_error', status: 502, errorType: null, message: 'Failed',
			rejectedResponse: { kind: 'excerpt', text: 'failed upstream', truncated: false } });
		expect(store.request(requestId).attempts[0]?.outcome).toMatchObject({ rejectedResponse: { kind: 'excerpt', truncated: true } });
		store.finish(requestId, 'failed');
		const sessionId = store.startSession('run', { kind: 'admission' });
		store.settleSession(sessionId, { kind: 'failed', error: { kind: 'timeout' } });
		expect(store.entries([], null)).toMatchObject([
			{ notice: { kind: 'request_failed', requestId } },
			{ notice: { kind: 'compaction_started', sessionId, requestCount: 0, attemptCount: 0 } },
		]);
		storage.sql.exec('UPDATE inference_requests SET created_at = ? WHERE id = ?', '2026-09-01T00:00:00.000Z', requestId);
		storage.sql.exec('UPDATE compaction_sessions SET created_at = ? WHERE id = ?', '2026-10-20T00:00:00.000Z', sessionId);

		store.prune(messages, new Date('2026-10-24'));
		expect(() => store.request(requestId)).toThrow('not retained');
		expect(storage.sql.exec('SELECT text FROM inference_body_chunks WHERE attempt_id = ?', attempt).toArray()).toEqual([]);
		expect(store.session(sessionId).outcome.kind).toBe('failed');
		store.prune(messages, new Date('2026-11-10'));
		expect(() => store.session(sessionId)).toThrow('not retained');
	});

	it('does not treat a missing non-null anchor as a newest-page notice', () => {
		const requestId = request();
		store.settle(store.startAttempt(requestId, '{}'), { kind: 'timeout' });
		store.finish(requestId, 'failed');
		const sessionId = store.startSession('run', { kind: 'admission' });
		store.settleSession(sessionId, { kind: 'failed', error: { kind: 'timeout' } });
		storage.sql.exec('UPDATE inference_requests SET anchor_seq = 999999 WHERE id = ?', requestId);
		storage.sql.exec('UPDATE compaction_sessions SET anchor_seq = 999999 WHERE id = ?', sessionId);

		expect(store.entries([], null)).toEqual([]);
	});

	it('moves a completed notice with its restored children when the summary is soft-deleted', () => {
		const child = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Restored child' }, 'provider_response');
		const sessionId = store.startSession('run', { kind: 'manual' });
		const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Deleted summary' }, 'compaction');
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, child.seq);
		storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', sessionId, summary.seq);
		store.settleSession(sessionId, { kind: 'succeeded', summarySeq: summary.seq });
		expect(store.entries([], null)).toEqual([]);

		messages.softDeleteLoopMessage(summary.seq);

		expect(store.entries([], null)).toMatchObject([{ notice: { kind: 'compaction_started', sessionId } }]);
		expect(store.entries([], summary.seq)).toEqual([]);
	});

	it('migrates dangling notice anchors in bounded batches', () => {
		for (let index = 0; index < 101; index++) {
			const id = `session-${String(index).padStart(3, '0')}`;
			const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Summary ${index}` }, 'compaction');
			storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', id, summary.seq);
			const child = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Child ${index}` }, 'provider_response');
			storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, child.seq);
			storage.sql.exec(`INSERT INTO compaction_sessions(id, run_id, trigger_json, position, anchor_seq, outcome_json, created_at)
				VALUES (?, 'run', '{"kind":"manual"}', ?, ?, ?, '2026-09-01T00:00:00.000Z')`, id, index + 0.5, 900000 + index, JSON.stringify({ kind: 'succeeded', summarySeq: summary.seq }));
		}
		for (let index = 0; index < 101; index++) {
			const id = `request-${String(index).padStart(3, '0')}`;
			storage.sql.exec(`INSERT INTO inference_requests(id, run_id, event_seq, purpose, state, position, anchor_seq, created_at)
				VALUES (?, 'run', ?, 'loop', ?, ?, ?, '2026-09-01T00:00:00.000Z')`, id, index, index === 0 ? 'failed' : 'pending', index + 0.5, 800000 + index);
		}
		storage.sql.exec("INSERT INTO inference_attempts(request_id, event_seq, started_at) VALUES ('request-000', 0, '2026-09-01T00:00:00.000Z')");
		const linked = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Linked response' }, 'provider_response', 'complete', { streamSeq: 1000 });
		storage.sql.exec("INSERT INTO inference_requests(id, run_id, event_seq, purpose, state, position, anchor_seq, message_seq, created_at) VALUES ('request-linked', 'run', 101, 'loop', 'succeeded', 102, 800101, ?, '2026-09-01T00:00:00.000Z')", linked.seq);
		storage.sql.exec("INSERT INTO inference_requests(id, run_id, event_seq, purpose, state, position, anchor_seq, message_seq, created_at) VALUES ('request-missing-message', 'run', 102, 'loop', 'failed', 103, 800102, 800102, '2026-09-01T00:00:00.000Z')");

		const sessionBatch = 16;
		for (let pass = 0; pass < Math.floor(101 / sessionBatch); pass += 1) {
			store.migrate(messages);
			expect(store.migrationStatus().anchorsPending).toBe(true);
			expect(storage.sql.exec<{ anchor_seq: number }>("SELECT anchor_seq FROM compaction_sessions WHERE id = 'session-100'").one().anchor_seq).toBe(900100);
		}
		store.migrate(messages);
		expect(store.migrationStatus().anchorsPending).toBe(true);
		expect(storage.sql.exec<{ anchor_seq: number }>("SELECT anchor_seq FROM compaction_sessions WHERE id = 'session-100'").one().anchor_seq).not.toBe(900100);
		expect(storage.sql.exec('SELECT id FROM inference_requests WHERE id = ?', 'request-000').toArray()).not.toEqual([]);
		const requestTotal = 103;
		for (let pass = 0; pass < Math.floor(requestTotal / sessionBatch); pass += 1) {
			store.migrate(messages);
			expect(store.migrationStatus().anchorsPending).toBe(true);
		}
		store.migrate(messages);
		expect(store.migrationStatus().anchorsPending).toBe(false);

		expect(storage.sql.exec('SELECT id FROM inference_requests WHERE id = ?', 'request-000').toArray()).toEqual([]);
		expect(storage.sql.exec('SELECT id FROM inference_attempts WHERE request_id = ?', 'request-000').toArray()).toEqual([]);
		expect(storage.sql.exec<{ anchor_seq: number | null }>("SELECT anchor_seq FROM inference_requests WHERE id = 'request-001'").one().anchor_seq).toBeNull();
		expect(storage.sql.exec<{ anchor_seq: number }>("SELECT anchor_seq FROM inference_requests WHERE id = 'request-linked'").one().anchor_seq).toBe(linked.seq);
		expect(storage.sql.exec('SELECT id FROM inference_requests WHERE id = ?', 'request-missing-message').toArray()).toEqual([]);
		const firstSummary = storage.sql.exec<{ seq: number }>("SELECT seq FROM loop_messages WHERE session_id = 'session-000'").one().seq;
		expect(store.entries([], firstSummary)).toMatchObject([{ notice: { kind: 'compaction_started', sessionId: 'session-000', requestCount: 0 } }]);
		expect(store.entries([], null).filter(entry => entry.kind === 'notice' && entry.notice.kind === 'compaction_started')).toEqual([]);
	});

	it('settles interrupted work after a restart and removes it when history is cleared', () => {
		const id = request();
		store.startAttempt(id, '{"messages":[]}');
		const sessionId = store.startSession('run', { kind: 'admission' });
		store.recoverInterrupted();
		expect(store.request(id)).toMatchObject({ state: 'failed', attempts: [{ outcome: { kind: 'interrupted' } }] });
		expect(store.session(sessionId).outcome).toEqual({ kind: 'failed', error: { kind: 'interrupted' } });
		store.clear();
		expect(store.entries([], null)).toEqual([]);
	});

	it('deletes an archived summary without restoring its children to the model context', () => {
		const child = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Old' }, 'provider_response');
		const first = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'First summary' }, 'compaction');
		const second = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Second summary' }, 'compaction');
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', first.seq, child.seq);
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', second.seq, first.seq);
		messages.softDeleteLoopMessage(first.seq);
		expect(messages.activeLoopMessageRows().map(row => row.seq)).toEqual([second.seq]);
		expect(messages.loopMessageRow(child.seq)?.compacted_by).toBe(second.seq);
	});

	it('keeps batch one when batch two of three fails and reports partial success', async () => {
		for (let index = 0; index < 3; index++) messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Batch ${index}` }, 'provider_response');
		const rows = messages.activeLoopMessageRows();
		const compact = vi.fn(async (_context, _bot, _settings, _runId, _signal, selected) => {
			if (compact.mock.calls.length === 2) {
				expect(JSON.parse(selected[0].message_json).content).toBe('Updated by batch one');
				throw new ProviderStructuredOutputValidationError(botText('en'), 'compaction', { message: 'Invalid', ownerMessage: 'The second batch failed.' } as never, { validationIssue: 'transcript_like_compaction' });
			}
			const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
			const summary = messages.insertLoopMessage(testResultContext, { runId: 'run', message: { role: 'assistant', content: 'Kept summary' }, origin: 'compaction', status: 'complete', position: selected[0].position, broadcast: false });
			storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', sessionId, summary.seq);
			storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, selected[0].seq);
			storage.sql.exec('UPDATE loop_messages SET message_json = ? WHERE seq = ?', JSON.stringify({ role: 'assistant', content: 'Updated by batch one' }), rows[1]!.seq);
			return selected;
		});
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, broadcastControl: vi.fn(), compactLoopMessageRowsForSession: compact,
			textTokenCalibration: () => ({ tokensPerCharacter: 1 }), renderLoopMessageRow: (_context: unknown, row: { message_json: string }) => JSON.parse(row.message_json),
			compactionPromptTokenLimit: () => 1, compactionRowsLeaveOutputBudget: () => true,
		});
		await expect(runtime.compactLoopMessageRowsInBatches(testResultContext, { text: botText('en') }, { model: 'test', text: botText('en') }, 'run', new AbortController().signal, rows, 'manual', {})).rejects.toThrow('second batch');
		expect(compact).toHaveBeenCalledTimes(2);
		const active = messages.activeLoopMessageRows();
		expect(active.map(row => JSON.parse(row.message_json).content)).toEqual(['Kept summary', 'Updated by batch one', 'Batch 2']);
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
		expect(store.session(sessionId).outcome).toEqual({ kind: 'partial', summarySeqs: [active[0]!.seq], failedBatchCount: 1, error: { kind: 'validation', issue: 'transcript_like_compaction', message: expect.stringContaining('The second batch failed.') } });
		expect(messages.loopMessagesPage(testResultContext, { page: 1 }).page.pages[0]?.compactionSessionId).toBe(sessionId);
	});

	it.each(['admission', 'manual', 'legacy_forced'] as const)('reuses the paid %s summary across unrelated deletions', async trigger => {
		const old = append();
		const unrelated = Array.from({ length: 4 }, (_, index) => messages.appendLoopMessage(testResultContext, 'later',
			{ role: 'user', content: `Unrelated row ${index}.` }, 'input'));
		const pendingDeletions = unrelated.slice();
		const callProviderForCompaction = vi.fn(async () => {
			const deleted = pendingDeletions.shift();
			if (deleted) messages.softDeleteLoopMessage(deleted.seq);
			return { content: 'I summarized the old history.', compactionReasoning: { selection: { kind: 'none' } } };
		});
		const events = new RuntimeEventsStore(storage);
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: {}, renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(), callProviderForCompaction,
			appendEvent: events.appendEvent.bind(events),
			textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
		});
		const text = botText('en');
		const bot = { id: 'reader', handle: 'reader', text, tickSettings: {}, toolSettings: {}, inferenceSettings: {} };
		const settings = { text, model: 'fixture', apiKey: 'fixture' };
		const selected = messages.activeLoopMessageRows().filter(row => row.seq === old.seq);
		const signal = new AbortController().signal;
		const retired = trigger === 'admission'
			? await runtime.compactLoopMessageRows(testResultContext, bot, settings, 'compact', signal, selected, 'auto', { allowedPromptTokens: 1000 })
			: await runtime.compactLoopMessageRowsInBatches(testResultContext, bot, settings, 'compact', signal, selected, trigger === 'manual' ? 'manual' : 'auto', {},
				trigger === 'legacy_forced' ? { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 } : undefined);
		expect(retired.map((row: { seq: number }) => row.seq)).toEqual([old.seq]);
		expect(callProviderForCompaction).toHaveBeenCalledTimes(1);
		const active = messages.activeLoopMessageRows();
		expect(active.slice(1).map(row => row.seq)).toEqual(unrelated.slice(1).map(row => row.seq));
		expect(active[0]?.origin).toBe('compaction');
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
		expect(store.session(sessionId)).toMatchObject({ trigger: { kind: trigger }, outcome: { kind: 'succeeded', summarySeq: active[0]!.seq } });
	});

	it('bounds paid replacements when the selected summary input keeps changing', async () => {
		const old = append();
		let revisions = 0;
		const callProviderForCompaction = vi.fn(async () => {
			const revised = JSON.stringify({ role: 'assistant', content: `Revised selected history ${++revisions}.` });
			storage.sql.exec('UPDATE loop_messages SET message_json = ? WHERE seq = ?', revised, old.seq);
			return { content: 'This summary is stale.', compactionReasoning: { selection: { kind: 'none' } } };
		});
		const events = new RuntimeEventsStore(storage);
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: {}, renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(), callProviderForCompaction,
			appendEvent: events.appendEvent.bind(events),
			textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
		});
		const text = botText('en');
		const bot = { id: 'reader', handle: 'reader', text, tickSettings: {}, toolSettings: {}, inferenceSettings: {} };
		await expect(runtime.compactLoopMessageRows(testResultContext, bot, { text, model: 'fixture', apiKey: 'fixture' }, 'compact',
			new AbortController().signal, messages.activeLoopMessageRows(), 'auto', { allowedPromptTokens: 1000 })).rejects.toMatchObject({ kind: 'compaction_history_changed' });
		expect(callProviderForCompaction).toHaveBeenCalledTimes(3);
		expect(messages.activeLoopMessageRows().map(row => row.seq)).toEqual([old.seq]);
		expect(messages.loopMessageRow(old.seq)?.compacted_by).toBeNull();
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
		expect(store.session(sessionId).outcome).toMatchObject({ kind: 'failed', error: { issue: 'compaction_history_changed' } });
	});

	it.each(['admission', 'manual', 'legacy_forced', 'manual with successes', 'admission after output limit'] as const)(
		'limits discarded requests across independent groups in %s', async trigger => {
			const onlyInvalidated = trigger !== 'manual with successes';
			const outputLimited = trigger === 'admission after output limit';
			const originals = Array.from({ length: 10 }, (_, index) => {
				const content = `Independent group ${index + 1}: ${'x'.repeat(outputLimited ? 8000 : 4000)}`;
				const row = messages.appendLoopMessage(testResultContext, 'outer', { role: 'assistant', content }, 'provider_response');
				return { seq: row.seq, content };
			});
			const requested: number[] = [];
			const callProviderForCompaction = vi.fn(async (_settings: unknown, input: ChatMessage[]) => {
				const selected = originals.filter(row => input.some(message => message.content === row.content));
				expect(selected).toHaveLength(outputLimited ? 2 : 1);
				requested.push(...selected.map(row => row.seq));
				if (outputLimited) {
					for (const row of selected) messages.softDeleteLoopMessage(row.seq);
					throw new ProviderCompactionOutputLimitError('{}', 'length', 'max_output_tokens');
				}
				if (onlyInvalidated || requested.length <= 2) messages.softDeleteLoopMessage(selected[0]!.seq);
				return { content: 'Short summary.', compactionReasoning: { selection: { kind: 'none' } } };
			});
			const text = botText('en');
			const bot = {
				id: 'bot_probe', handle: 'probe', homeWorldId: 'wld_probe', homeWorldHandle: 'probe', text, instructionLocale: 'en',
				displayName: { lang: 'en', text: 'Probe' }, prompt: { lang: 'en', text: 'Probe.' },
				language: { primary: 'en', secondary: [] }, inferenceSettings: {}, toolSettings: {},
				tickSettings: { contextWindowTokens: 16_000, compactionMaxCharacters: 4_000 },
			} as unknown as RuntimeBotDocument;
			const settings = { text, model: 'fixture', apiKey: 'fixture' };
			const events = new RuntimeEventsStore(storage);
			const runtime = Object.assign(Object.create(BotRuntime.prototype), {
				state: { storage }, env: {}, renewProgressLease: vi.fn(), broadcast: vi.fn(), broadcastControl: vi.fn(),
				appendEvent: events.appendEvent.bind(events), callProviderForCompaction,
				botWithCurrentRuntimeBudget: async () => bot,
				activeProviderRequestMessages: () => [{ role: 'assistant', content: 'Current transcript' }],
				textTokenCalibration: () => ({ tokensPerCharacter: 0.25, sampleCount: 0 }),
				estimateProviderPromptTokens: () => ({ promptTokens: 20_000, source: 'fixture', calibrationSampleCount: 0 }),
				compactionPromptTokenLimit: () => outputLimited ? 6_000 : 2_000, compactionRowsLeaveOutputBudget: () => true,
				...(outputLimited ? {
					filteredProviderHistoryRowsForSelection: (_context: unknown, rows: Array<{ seq: number; message_json: string }>) => ({
						estimates: rows.map(row => ({ row, contextTokens: 2_000 })),
						contextMessagesBySeq: new Map(rows.map(row => [row.seq, JSON.parse(row.message_json)])),
					}),
				} : {}),
			});
			const signal = new AbortController().signal;
			const cost = trigger === 'legacy_forced' ? { providerCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, usageMissingCalls: 0 } : undefined;
			const result = trigger === 'admission' || outputLimited
				? runtime.ensureProviderPromptWithinBudget(bot, settings, 'outer', signal, [])
				: runtime.compactLoopMessageRowsInBatches(testResultContext, bot, settings, 'outer', signal, messages.activeLoopMessageRows(), cost ? 'auto' : 'manual', {}, cost);
			if (outputLimited) {
				await expect(result).rejects.toMatchObject({ kind: 'prompt_context_compaction_limit', attempts: 3 });
				expect(callProviderForCompaction).toHaveBeenCalledTimes(3);
				expect(requested).toEqual(originals.slice(0, 6).map(row => row.seq));
				expect(messages.activeLoopMessageRows().map(row => row.seq)).toEqual(originals.slice(6).map(row => row.seq));
			} else if (onlyInvalidated) {
				await expect(result).rejects.toMatchObject({ kind: 'compaction_history_changed' });
				expect(requested).toEqual(originals.slice(0, 3).map(row => row.seq));
				expect(messages.activeLoopMessageRows().map(row => row.seq)).toEqual(originals.slice(3).map(row => row.seq));
			} else {
				await expect(result).resolves.toHaveLength(8);
				expect(requested).toEqual(originals.map(row => row.seq));
				expect(messages.activeLoopMessageRows().map(row => row.origin)).toEqual(Array(8).fill('compaction'));
			}
		},
	);

	it('reconsiders a source after a manual batch retires its dependent', async () => {
		const source = messages.appendLoopMessage(testResultContext, 'source', { role: 'assistant', content: 'Original body' }, 'provider_response');
		const dependent = messages.appendLoopMessage(testResultContext, 'dependent', { role: 'assistant', content: 'Reference to the original body' }, 'provider_response');
		const compact = vi.fn(async (_context, _bot, _settings, _runId, _signal, selected) => {
			const row = selected[0];
			if (row.seq === source.seq && messages.loopMessageRow(dependent.seq)?.compacted_by == null) return [];
			const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
			const summary = messages.insertLoopMessage(testResultContext, { runId: 'manual', message: { role: 'assistant', content: 'Summary' }, origin: 'compaction', status: 'complete', position: row.position, broadcast: false });
			storage.sql.exec('UPDATE loop_messages SET session_id = ? WHERE seq = ?', sessionId, summary.seq);
			storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, row.seq);
			return selected;
		});
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, broadcastControl: vi.fn(), compactLoopMessageRowsForSession: compact,
			textTokenCalibration: () => ({ tokensPerCharacter: 1 }),
			renderLoopMessageRow: (_context: unknown, row: { message_json: string }) => JSON.parse(row.message_json),
			compactionPromptTokenLimit: () => 1, compactionRowsLeaveOutputBudget: () => true,
		});
		const text = botText('en');
		const retired = await runtime.compactLoopMessageRowsInBatches(testResultContext, { text }, { model: 'test', text }, 'manual',
			new AbortController().signal, messages.activeLoopMessageRows(), 'manual', {});
		expect(compact.mock.calls.map(call => call[5].map((row: { seq: number }) => row.seq))).toEqual([[source.seq], [dependent.seq], [source.seq]]);
		expect(retired.map((row: { seq: number }) => row.seq)).toEqual([source.seq, dependent.seq]);
		expect(messages.activeLoopMessageRows().map(row => row.origin)).toEqual(['compaction', 'compaction']);
	});

	it.each(['single', 'batched'] as const)('keeps the missing-summary error after a %s batch retires history', async (mode) => {
		messages.appendLoopMessage(testResultContext, 'source', { role: 'assistant', content: 'Old history' }, 'provider_response');
		const rows = messages.activeLoopMessageRows();
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, compactLoopMessageRowsForSession: async () => rows, compactLoopMessageBatchesForSession: async () => rows,
		});
		const text = botText('en');
		const method = mode === 'single' ? runtime.compactLoopMessageRows : runtime.compactLoopMessageRowsInBatches;
		await expect(method.call(runtime, testResultContext, { text }, { model: 'test', text }, 'manual',
			new AbortController().signal, rows, 'manual', {})).rejects.toMatchObject({ kind: 'missing_compaction_summary' });
		const sessionId = storage.sql.exec<{ id: string }>('SELECT id FROM compaction_sessions LIMIT 1').one().id;
		expect(store.session(sessionId).outcome).toMatchObject({ kind: 'failed', error: { issue: 'missing_compaction_summary' } });
	});

	it('rejects synthetic assistant writes that do not name their source', () => {
		expect(() => messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Unknown source' }, 'synthetic_context')).toThrow('requires a source');
		expect(messages.activeLoopMessageRows()).toEqual([]);
	});

	it('keeps a pending retry on the newest page after its original anchor is compacted', () => {
		const anchor = messages.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'Before retry' }, 'input');
		const id = request();
		const first = store.startAttempt(id, '{"messages":[]}');
		store.settle(first, { kind: 'dropped_invalid_output', droppedCalls: [] });
		const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Summary' }, 'compaction');
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, anchor.seq);
		store.begin({ runId: 'run', eventSeq: 2, purpose: 'loop', existingId: id });
		store.startAttempt(id, '{"messages":[{"role":"assistant","content":"Summary"}]}');
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', requestId: id }]);
		expect(store.entries([], summary.seq)).toEqual([]);
	});

	it('reports the context changed by the deletion transaction after a concurrent compaction', async () => {
		const row = append();
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage }, readStatus: async () => { await gate; return { status: 'idle' }; }, broadcastControl: vi.fn() });
		const deleting = runtime.deleteLoopMessage('participant', row.seq);
		const summary = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Summary' }, 'compaction');
		storage.sql.exec('UPDATE loop_messages SET compacted_by = ? WHERE seq = ?', summary.seq, row.seq);
		release();
		expect(await deleting).toMatchObject({ changedContext: false });
		expect(await runtime.deleteLoopMessage('participant', row.seq)).toMatchObject({ changedContext: false });
	});

	it('blocks a delayed provider rejection after a full storage clear', async () => {
		let rejectFetch!: (error: unknown) => void;
		let active = true;
		const fetchGate = new Promise<never>((_resolve, reject) => { rejectFetch = reject; });
		const deletingStorage = Object.assign(storage, { deleteAll: async () => {
			const tables = storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").toArray();
			for (const table of tables) storage.database.exec(`DROP TABLE ${table.name}`);
		} });
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: {
				storage: Object.assign(deletingStorage, { sync: async () => {} }),
				blockConcurrencyWhile: async (closure: () => Promise<unknown>) => closure(),
				getWebSockets: () => [],
			}, env: {},
			renewProgressLease: vi.fn(), throwIfStopped: vi.fn(),
			beginMaintenanceOperation: vi.fn(), finishMaintenanceOperation: vi.fn(), broadcastControl: vi.fn(),
			fetchProviderResponse: vi.fn(async () => fetchGate),
		});
		const pending = withRunExecution(() => active, new AbortController().signal, () => runtime.callProvider({ text: botText('en'), model: 'test', baseUrl: 'https://example.test/v1' }, [], [], 'run', 1, new AbortController().signal, 'participant')).catch((error: unknown) => error);
		await vi.waitFor(() => expect(runtime.fetchProviderResponse).toHaveBeenCalledOnce());
		settleOutsideExecution(() => store.failPending('run', { kind: 'interrupted' }));
		active = false;
		await runtime.clearRuntimeStorage('participant');
		rejectFetch(new Error('The old fetch failed.'));
		expect(await pending).toMatchObject({ name: 'TickStoppedError' });
		for (const table of ['inference_requests', 'inference_attempts', 'inference_body_chunks', 'compaction_sessions']) expect(storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n).toBe(0);
	});

	it('blocks unscoped writers after the stored clear marker', () => {
		storage.sql.exec("INSERT INTO runtime_state(key, value_json) VALUES ('runtime_storage_cleared_at', ?)", JSON.stringify('2026-10-24'));
		expect(() => request()).toThrow('was erased');
		expect(() => messages.insertLoopMessage(testResultContext, { runId: 'run', origin: 'provider_response', message: { role: 'assistant', content: 'Late' }, broadcast: false })).toThrow('was erased');
		expect(storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM loop_messages').one().n).toBe(0);
	});

	it('settles pending requests and sessions inside terminal finalization', async () => {
		const id = request();
		store.startAttempt(id, '{"messages":[]}');
		const sessionId = store.startSession('run', { kind: 'admission' });
		let active = true;
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, liveness: { read: () => active ? { kind: 'active', runId: 'run' } : null, finish: () => { active = false; return { kind: 'finalizing' }; } },
			hasTerminalEvent: () => false, settlePendingTool: vi.fn(), markPendingCompactionEventsFailed: vi.fn(), appendEvent: vi.fn(), reconcileRunJournal: vi.fn(),
		});
		await runtime.finalizeRun(testResultContext, 'run', 'tick_stopped', { message: 'Stopped.' });
		expect(store.request(id)).toMatchObject({ state: 'failed', attempts: [{ outcome: { kind: 'interrupted' } }] });
		expect(store.session(sessionId).outcome).toEqual({ kind: 'failed', error: { kind: 'interrupted' } });
		expect(store.entries([], null).some(entry => entry.kind === 'live')).toBe(false);
	});

	it('keeps a large response in bounded chunks and reads it without loss', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{"messages":[]}');
		const response = '"\\'.repeat(1_100_000);
		store.settle(attempt, { kind: 'success', response });
		expect(store.request(id).attempts[0]?.outcome).toEqual({ kind: 'success', response });
		expect(storage.sql.exec<{ n: number }>('SELECT MAX(length(text)) AS n FROM inference_body_chunks').one().n).toBeLessThan(2_000_000);
		expect(storage.sql.exec<{ n: number }>('SELECT length(outcome_json) AS n FROM inference_attempts WHERE id = ?', attempt).one().n).toBeLessThan(100);
	});

	it('preserves invalid outcomes when moving historical exact requests', () => {
		const row = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Invalid' }, 'dropped_provider_response', 'invalid', { streamSeq: 1 });
		messages.recordLoopMessageLog(row.seq, 'provider_request', '{"messages":[]}');
		messages.recordLoopMessageLog(row.seq, 'provider_response', JSON.stringify({ droppedToolCalls: [{ id: 'bad', name: 'action', reason: 'invalid_arguments_json' }] }));
		store.migrate(messages);
		expect(store.requestForMessage(row.seq)).toMatchObject({ state: 'failed', attempts: [{ outcome: { kind: 'dropped_invalid_output', droppedCalls: [{ id: 'bad' }] } }] });
	});

	it('caps delta depth and reconstructs the body at the limit exactly', () => {
		const id = request();
		let atLimit = '';
		let atLimitId = 0;
		let last = 0;
		for (let index = 0; index < 300; index++) {
			const body = 'shared system prompt '.repeat(40) + index;
			last = store.startAttempt(id, body);
			let depth = 0;
			let next = storage.sql.exec<{ base_id: number | null }>('SELECT base_id FROM inference_attempts WHERE id = ?', last).one().base_id;
			while (next !== null) { depth++; next = storage.sql.exec<{ base_id: number | null }>('SELECT base_id FROM inference_attempts WHERE id = ?', next).one().base_id; }
			expect(depth).toBeLessThanOrEqual(agentLogDeltaDepthLimit);
			if (depth === agentLogDeltaDepthLimit) { atLimit = body; atLimitId = last; }
		}
		expect(atLimitId).toBeGreaterThan(0);
		expect(store.body(atLimitId)).toBe(atLimit);
		const sql = vi.spyOn(storage.sql, 'exec');
		store.startAttempt(id, 'shared system prompt '.repeat(40) + 'next');
		expect(sql.mock.calls.length).toBeLessThan(80);
	});

	it('keeps an emoji intact at a common-prefix cut', () => {
		const id = request();
		store.startAttempt(id, 'a'.repeat(100) + '😀 first');
		const body = 'a'.repeat(100) + '😁 next';
		const attempt = store.startAttempt(id, body);
		expect(store.body(attempt)).toBe(body);
		expect(storage.sql.exec<{ prefix_length: number }>('SELECT prefix_length FROM inference_attempts WHERE id = ?', attempt).one().prefix_length).toBe(100);
	});

	it('keeps an emoji intact at a fixed chunk cut', () => {
		const body = 'a'.repeat(63_999) + '😀 tail';
		const attempt = store.startAttempt(request(), body);
		expect(store.body(attempt)).toBe(body);
		expect(storage.sql.exec<{ text: string }>('SELECT text FROM inference_body_chunks WHERE attempt_id = ? ORDER BY chunk_index', attempt).toArray().map(row => row.text)).toEqual(['a'.repeat(63_999), '😀 tail']);
	});

	it('serves live text from memory and bounds stream flushes by bytes and time', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		let now = 1_000;
		vi.spyOn(Date, 'now').mockImplementation(() => now);
		const writes = vi.spyOn(storage, 'transactionSync');
		for (let index = 0; index < 10_000; index++) store.partial('run', 1, { kind: 'content', text: 'x'.repeat(20) });
		expect(writes.mock.calls.length).toBeLessThanOrEqual(Math.floor(200_000 / 4_096));
		expect(JSON.parse(store.request(id).attempts[0]!.partialResponse!).content).toBe('x'.repeat(200_000));
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', partialResponse: store.request(id).attempts[0]!.partialResponse }]);
		now = Date.now() + 1_000_000;
		store.partial('run', 1, { kind: 'reasoning', source: 'plain', text: 'Timed flush' });
		const recovered = new AgentLogStore(storage);
		recovered.recoverInterrupted();
		expect(recovered.request(id).attempts[0]).toMatchObject({ outcome: { kind: 'interrupted' } });
		expect(JSON.parse(recovered.request(id).attempts[0]!.partialResponse!).reasoning).toBe('Timed flush');
		store.settle(attempt, { kind: 'timeout' });
		expect(JSON.parse(new AgentLogStore(storage).request(id).attempts[0]!.partialResponse!).content).toHaveLength(200_000);
	});

	it('keeps typed partial reasoning in memory, on disk, and after recovery without opaque bytes', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		const deltas: AgentLogStreamDelta[] = [
			{ kind: 'reasoning', source: 'plain', text: 'Plain' },
			{ kind: 'reasoning', source: 'detail', text: 'Sum', part: { kind: 'readable', type: 'reasoning.summary', index: 0, id: 'summary', text: 'Sum' } },
			{ kind: 'reasoning', source: 'detail', text: 'mary', part: { kind: 'readable', type: 'reasoning.summary', index: 0, id: 'summary', text: 'mary' } },
			{ kind: 'reasoning', source: 'detail', part: { kind: 'opaque', type: 'reasoning.encrypted', index: 1, id: 'secret' } },
			{ kind: 'reasoning', source: 'detail', part: { kind: 'opaque', type: 'future.type', id: 'future' } },
		];
		for (const delta of deltas) store.partial('run', 1, delta);
		store.partial('run', 1, deltas[3]!);
		store.partial('run', 1, { kind: 'reasoning', source: 'detail', part: { kind: 'readable', type: 'future.type', id: 'future', text: 'OPAQUE', data: 'OPAQUE' } } as unknown as AgentLogStreamDelta);
		const expected = {
			content: '', reasoning: 'PlainSummary', reasoningParts: [
				{ kind: 'text', text: 'Plain' },
				{ kind: 'readable', type: 'reasoning.summary', index: 0, id: 'summary', text: 'Summary' },
				{ kind: 'opaque', type: 'reasoning.encrypted', index: 1, id: 'secret' },
				{ kind: 'opaque', type: 'future.type', id: 'future' },
			], toolCalls: [],
		};
		const partial = store.request(id).attempts[0]!.partialResponse!;
		expect(JSON.parse(partial)).toEqual(expected);
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', partialResponse: partial }]);
		expect(partial).not.toContain('OPAQUE');
		store.settle(attempt, { kind: 'interrupted' });
		const recovered = new AgentLogStore(storage);
		recovered.recoverInterrupted();
		expect(JSON.parse(recovered.request(id).attempts[0]!.partialResponse!)).toEqual(expected);
		const stored = storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", attempt).toArray().map(row => row.text).join('');
		expect(JSON.parse(stored)).toEqual(expected);
		expect(stored).not.toContain('OPAQUE');
	});

	it.each([true, false])('keeps settled reasoning safe in the outcome and recovered history when completed=%s', async completed => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		const deltas: AgentLogStreamDelta[] = [];
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			agentLogs: store, runtimeMessageStore: () => messages,
			clearPendingTool: () => {}, throwIfStopped: () => {},
			broadcastProviderDelta: (runId: string, seq: number, delta: AgentLogStreamDelta) => {
				deltas.push(delta);
				store.partial(runId, seq, delta);
			},
		});
		const details = [
			{ type: 'reasoning.text', index: 0, text: 'Text' },
			{ type: 'reasoning.summary', index: 1, summary: 'Summary' },
			{ type: 'reasoning.encrypted', index: 2, text: 'OPAQUE_ENCRYPTED', data: 'EXACT_SIGNATURE' },
			{ type: 'future.type', index: 3, text: 'OPAQUE_FUTURE' },
		];
		const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: 'Reply', reasoning: 'Plain', reasoning_details: details } }] })}\n\n`;
		const body = new ReadableStream<Uint8Array>({ start(controller) {
			controller.enqueue(new TextEncoder().encode(frame + (completed ? 'data: [DONE]\n\n' : '')));
			controller.close();
		} });
		let response: ProviderResponse;
		try {
			response = await runtime.consumeProviderResponse('run', 1, body, new AbortController().signal);
			expect(completed).toBe(true);
		} catch (error) {
			expect(completed).toBe(false);
			expect(error).toBeInstanceOf(ProviderResponseInterruptedError);
			response = (error as ProviderResponseInterruptedError).response;
		}
		expect(response.reasoning).toBe('Plain\n\nText\n\nSummary');
		expect(response.reasoningDetails).toEqual(details);
		expect(JSON.stringify(deltas)).not.toContain('OPAQUE');
		const raw = JSON.stringify({ message: { role: 'assistant', content: response.content, reasoning: response.reasoning, reasoning_format: response.reasoningFormat, reasoning_details: response.reasoningDetails } });
		store.settle(attempt, { kind: completed ? 'success' : 'interrupted', response: raw });
		store.stageResponsePublication({ kind: 'provider_response', runId: 'run', requestId: id, eventSeq: 1, attemptId: attempt, assistantSeq: null, pendingCallIds: [] });
		runtime.settleResponsePublication(testResultContext, 'run', null);
		const saved = new AgentLogStore(storage).request(id).attempts[0]!;
		expect(saved.outcome).toMatchObject({ response: raw });
		expect(JSON.parse(raw).message.reasoning).toBe('Plain\n\nText\n\nSummary');
		expect(JSON.parse(saved.partialResponse!).reasoning).toBe('PlainTextSummary');
		expect(saved.partialResponse).not.toContain('OPAQUE');
		const row = messages.loopMessagesAfter(testResultContext, 0)[0]!;
		expect(row.message.reasoning).toBe('Plain\n\nText\n\nSummary');
		expect(row.message.reasoning_format).toBe('readable_v1');
		expect(row.message.reasoning_details).toEqual(details);
		expect(reasoningTextFromDetails(row.message.reasoning_details!)).toBe('TextSummary');
		expect(store.requestForMessage(row.seq)?.id).toBe(id);
	});

	it('keeps interleaved readable parts in arrival order through a flush', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		store.partial('run', 1, { kind: 'reasoning', source: 'detail', text: 'A', part: { kind: 'readable', type: 'reasoning.text', index: 0, text: 'A' } });
		store.partial('run', 1, { kind: 'reasoning', source: 'plain', text: 'B' });
		store.partial('run', 1, { kind: 'reasoning', source: 'detail', text: 'C', part: { kind: 'readable', type: 'reasoning.text', index: 0, text: 'C' } });
		const partial = store.request(id).attempts[0]!.partialResponse!;
		expect(JSON.parse(partial)).toMatchObject({ reasoning: 'ABC', reasoningParts: [
			{ kind: 'readable', text: 'A' }, { kind: 'text', text: 'B' }, { kind: 'readable', text: 'C' },
		] });
		store.settle(attempt, { kind: 'interrupted' });
		expect(new AgentLogStore(storage).request(id).attempts[0]!.partialResponse).toBe(partial);
	});

	it('flushes an opaque-only partial response at settlement', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		store.partial('run', 1, { kind: 'reasoning', source: 'detail', part: { kind: 'opaque', type: 'future.type', index: 0 } });
		store.settle(attempt, { kind: 'timeout' });
		expect(JSON.parse(new AgentLogStore(storage).request(id).attempts[0]!.partialResponse!)).toEqual({
			content: '', reasoning: '', reasoningParts: [{ kind: 'opaque', type: 'future.type', index: 0 }], toolCalls: [],
		});
	});

	it('migrates legacy partial reasoning in resumable batches and never repairs on read', () => {
		let id = '';
		let lastAttempt = 0;
		const oversized = JSON.stringify({ content: 'Reply'.repeat(800), reasoning: 'OPAQUE_LEGACY', toolCalls: [] });
		for (let eventSeq = 1; eventSeq <= 17; eventSeq++) {
			id = request(eventSeq);
			const attempt = store.startAttempt(id, '{}');
			lastAttempt = attempt;
			store.settle(attempt, { kind: 'interrupted' });
			const body = eventSeq === 17 ? oversized : JSON.stringify({ content: 'Reply', reasoning: 'OPAQUE_LEGACY', toolCalls: [] });
			for (let offset = 0, index = 0; offset < body.length; offset += 1000, index += 1) {
				storage.sql.exec("INSERT INTO inference_body_chunks(attempt_id, kind, chunk_index, text) VALUES (?, 'partial', ?, ?)", attempt, index, body.slice(offset, offset + 1000));
			}
			storage.sql.exec("UPDATE inference_attempts SET partial_response = 'retained' WHERE id = ?", attempt);
		}
		const original = storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", lastAttempt).toArray().map(row => row.text).join('');
		expect(original).toBe(oversized);
		expect(store.request(id).attempts[0]!.partialResponse).not.toContain('OPAQUE_LEGACY');
		expect(storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", lastAttempt).toArray().map(row => row.text).join('')).toBe(original);
		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		vi.spyOn(storage.sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec);
		store.migrate(messages);
		expect(queries.some(query => query.includes('AS present FROM inference_attempts'))).toBe(true);
		expect(queries.some(query => /SELECT id, partial_response FROM/i.test(query))).toBe(false);
		expect(store.migrationStatus().partialReasoningPending).toBe(true);
		expect(storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", lastAttempt).toArray().map(row => row.text).join('')).toBe(original);
		const restarted = new AgentLogStore(storage);
		restarted.migrate(messages);
		expect(restarted.migrationStatus().partialReasoningPending).toBe(false);
		const migrated = storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", lastAttempt).toArray().map(row => row.text).join('');
		expect(JSON.parse(migrated)).toEqual({ content: 'Reply'.repeat(800), reasoning: '', reasoningParts: [{ kind: 'opaque', type: null }], toolCalls: [] });
		restarted.migrate(messages);
		expect(storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = ? AND kind = 'partial' ORDER BY chunk_index", lastAttempt).toArray().map(row => row.text).join('')).toBe(migrated);
	});

	it('rolls a partial batch back when one body is unreadable', () => {
		for (let eventSeq = 1; eventSeq <= 2; eventSeq += 1) {
			const id = request(eventSeq);
			const attempt = store.startAttempt(id, '{}');
			store.settle(attempt, { kind: 'interrupted' });
			storage.sql.exec("INSERT INTO inference_body_chunks(attempt_id, kind, chunk_index, text) VALUES (?, 'partial', 0, ?)", attempt, eventSeq === 1 ? JSON.stringify({ content: 'Keep', reasoning: 'OPAQUE_LEGACY', toolCalls: [] }) : '{');
			storage.sql.exec("UPDATE inference_attempts SET partial_response = 'retained' WHERE id = ?", attempt);
		}
		const before = storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = 1 AND kind = 'partial'").one().text;
		expect(() => store.migrate(messages)).toThrow(/unsupported shape/);
		expect(store.migrationStatus().partialReasoningPending).toBe(true);
		expect(storage.sql.exec<{ text: string }>("SELECT text FROM inference_body_chunks WHERE attempt_id = 1 AND kind = 'partial'").one().text).toBe(before);
		expect(storage.sql.exec("SELECT value_json FROM runtime_state WHERE key = 'agent_log_partial_reasoning_v1'").toArray()).toEqual([]);
	});

	it('pages missing authors by 16 and legacy requests by 4', () => {
		const seqs: number[] = [];
		for (let index = 0; index < 17; index += 1) {
			const row = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: `Author ${index}` }, 'provider_response', 'complete', { streamSeq: index + 1 });
			seqs.push(row.seq);
			storage.sql.exec('UPDATE loop_messages SET author_json = NULL WHERE seq = ?', row.seq);
			messages.recordLoopMessageLog(row.seq, 'provider_request', JSON.stringify({ messages: [{ role: 'user', content: `body ${index}` }] }));
		}
		store.migrate(messages);
		const missingAuthors = seqs.filter(seq => storage.sql.exec<{ author_json: string | null }>('SELECT author_json FROM loop_messages WHERE seq = ?', seq).one().author_json === null);
		expect(missingAuthors).toEqual([seqs[16]]);
		expect(store.migrationStatus().authorsPending).toBe(true);
		expect(storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_message_logs WHERE kind = 'provider_request'").one().n).toBe(13);
		expect(store.migrationStatus().requestsPending).toBe(true);
		store.migrate(messages);
		expect(store.migrationStatus().authorsPending).toBe(false);
		expect(storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_messages WHERE author_json IS NULL").one().n).toBe(0);
		expect(storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_message_logs WHERE kind = 'provider_request'").one().n).toBe(9);
		for (let pass = 0; pass < 3; pass += 1) store.migrate(messages);
		expect(store.migrationStatus().requestsPending).toBe(false);
		expect(storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM loop_message_logs WHERE kind = 'provider_request'").one().n).toBe(0);
	});

	it('flushes the last partial text at settlement', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		store.partial('run', 1, { kind: 'content', text: 'Last text' });
		expect(new AgentLogStore(storage).request(id).attempts[0]!.partialResponse).toBeNull();
		store.settle(attempt, { kind: 'interrupted' });
		expect(JSON.parse(new AgentLogStore(storage).request(id).attempts[0]!.partialResponse!).content).toBe('Last text');
	});

	it('selects nested fields from stored records through the public store methods', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		store.settle(attempt, { kind: 'dropped_invalid_output', droppedCalls: [{ id: 'call', name: 'action', reason: 'invalid', argumentsPreview: '{}' }] });
		const leaked = { kind: 'dropped_invalid_output', internalSecret: 'private', droppedCalls: [{ id: 'call', name: 'action', reason: 'invalid', argumentsPreview: '{}', internalSecret: 'private' }] };
		storage.sql.exec("UPDATE inference_body_chunks SET text = ? WHERE attempt_id = ? AND kind = 'outcome'", JSON.stringify(leaked), attempt);
		const row = append();
		storage.sql.exec('UPDATE loop_messages SET author_json = ? WHERE seq = ?', JSON.stringify({ kind: 'model', internalSecret: 'private' }), row.seq);
		const sessionId = store.startSession('run', { kind: 'manual' });
		storage.sql.exec('UPDATE compaction_sessions SET trigger_json = ?, outcome_json = ? WHERE id = ?', JSON.stringify({ kind: 'manual', internalSecret: 'private' }), JSON.stringify({ kind: 'failed', error: leaked, internalSecret: 'private' }), sessionId);
		for (const value of [store.request(id), store.summary(id), store.entries([row], null), store.session(sessionId)]) expect(JSON.stringify(value)).not.toContain('internalSecret');
	});

	it('contains unknown outcomes and rejects unsupported trigger metadata', () => {
		const id = request();
		const attempt = store.startAttempt(id, '{}');
		store.settle(attempt, { kind: 'timeout' });
		storage.sql.exec("UPDATE inference_body_chunks SET text = ? WHERE attempt_id = ? AND kind = 'outcome'", '{"kind":"unknown","internalSecret":"private"}', attempt);
		expect(store.request(id).attempts[0]?.outcome).toEqual({ kind: 'unknown' });
		expect(store.summary(id).failures).toEqual([{ attemptId: attempt, outcome: { kind: 'unknown' } }]);
		const row = append();
		storage.sql.exec("UPDATE inference_body_chunks SET text = ? WHERE attempt_id = ? AND kind = 'outcome'", '{"kind":"timeout"}', attempt);
		storage.sql.exec('UPDATE loop_messages SET author_json = ? WHERE seq = ?', '{"kind":"unknown"}', row.seq);
		expect(store.entries([row], null)).toMatchObject([{ kind: 'message', author: { kind: 'unknown' } }]);
		const sessionId = store.startSession('other', { kind: 'manual' });
		storage.sql.exec('UPDATE compaction_sessions SET outcome_json = ? WHERE id = ?', '{"kind":"unknown"}', sessionId);
		expect(store.session(sessionId).outcome).toEqual({ kind: 'failed', error: { kind: 'unknown' } });
		storage.sql.exec('UPDATE compaction_sessions SET outcome_json = ?, trigger_json = ? WHERE id = ?', '{"kind":"pending"}', '{"kind":"unknown"}', sessionId);
		expect(() => store.session(sessionId)).toThrow('The stored agent log has an unsupported shape.');
	});

	it('contains one unknown author between valid entries', () => {
		const rows = [append(), append(), append()];
		storage.sql.exec('UPDATE loop_messages SET author_json = ? WHERE seq = ?', '{"kind":"future_author","internalSecret":"private"}', rows[1]!.seq);
		const entries = store.entries(rows, null);
		expect(entries).toMatchObject([{ kind: 'message', author: { kind: 'model' } }, { kind: 'message', author: { kind: 'unknown' } }, { kind: 'message', author: { kind: 'model' } }]);
		expect(JSON.stringify(entries)).not.toContain('internalSecret');
	});

	it('keeps page read counts flat across messages and failed attempts', () => {
		const rows = [];
		for (let seq = 1; seq <= 120; seq++) {
			const id = request(seq);
			store.settle(store.startAttempt(id, '{}'), { kind: 'provider_error', status: 429, errorType: 'busy', message: 'Retry.' });
			store.settle(store.startAttempt(id, '{}'), { kind: 'success', response: 'Reply' });
			store.finish(id, 'succeeded');
			rows.push(messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: 'Reply' }, 'provider_response', 'complete', { streamSeq: seq }));
		}
		const sql = vi.spyOn(storage.sql, 'exec');
		const single = store.entries(rows.slice(0, 1), null);
		const singleReads = sql.mock.calls.length;
		sql.mockClear();
		const page = store.entries(rows, null);
		expect(page).toHaveLength(120);
		expect(page.every(entry => entry.kind === 'message' && entry.attempts?.count === 2 && entry.attempts.failures.length === 1)).toBe(true);
		expect(single).toHaveLength(1);
		expect(sql.mock.calls.length).toBe(singleReads);
		expect(singleReads).toBeLessThanOrEqual(6);
	});

	it('counts pending journals without request references for their removal sweep', () => {
		storage.sql.exec('INSERT INTO runtime_state(key, value_json) VALUES (?, ?)', 'pending_tool_v3', JSON.stringify({ kind: 'provider_group', runId: 'run' }));
		expect(store.migrationStatus().legacyPendingRequestsRemain).toBe(true);
		storage.sql.exec('UPDATE runtime_state SET value_json = ? WHERE key = ?', JSON.stringify({ kind: 'provider_group', runId: 'run', requestId: 'request', requestEventSeq: 1 }), 'pending_tool_v3');
		expect(store.migrationStatus().legacyPendingRequestsRemain).toBe(false);
	});

	it('identifies each stream attempt and counts its deltas in live entries', () => {
		const id = request();
		const first = store.startAttempt(id, '{}');
		store.partial('run', 1, { kind: 'content', text: 'A' });
		store.partial('run', 1, { kind: 'content', text: 'B' });
		expect(store.streamState('run', 1)).toEqual({ kind: 'stream', attemptId: first, revision: 2 });
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', attemptId: first, deltaRevision: 2 }]);
		store.settle(first, { kind: 'provider_error', status: null, errorType: null, message: 'Retry' });
		const second = store.startAttempt(id, '{}');
		store.partial('run', 1, { kind: 'content', text: 'New attempt' });
		expect(store.streamState('run', 1)).toEqual({ kind: 'stream', attemptId: second, revision: 1 });
		expect(store.entries([], null)).toMatchObject([{ kind: 'live', attemptId: second, deltaRevision: 1 }]);
	});

	it('rolls back request completion if the response journal cannot be written', () => {
		const id = request();
		const attemptId = store.startAttempt(id, '{}');
		storage.database.exec("CREATE TRIGGER fail_publication BEFORE INSERT ON runtime_state WHEN NEW.key = 'pending_response_v1' BEGIN SELECT RAISE(ABORT, 'publication failed'); END");
		expect(() => storage.transactionSync(() => {
			store.settle(attemptId, { kind: 'success', response: '{"message":{"role":"assistant","content":"Retained"}}' });
			store.stageResponsePublication({ kind: 'provider_response', requestId: id, attemptId, runId: 'run', eventSeq: 1, assistantSeq: null, pendingCallIds: [] });
			store.finish(id, 'succeeded');
		})).toThrow('publication failed');
		expect(store.request(id)).toMatchObject({ state: 'pending', messageSeq: null, attempts: [{ outcome: null }] });
		expect(store.responsePublication('run')).toBeNull();
	});

	it('plans unlinked requests on the partial index', () => {
		const queries: string[] = [];
		const exec = storage.sql.exec.bind(storage.sql);
		const sql = vi.spyOn(storage.sql, 'exec');
		sql.mockImplementation(((query: string, ...bindings: unknown[]) => {
			queries.push(query);
			return exec(query, ...bindings);
		}) as typeof storage.sql.exec);
		store.entries([], null);
		sql.mockRestore();
		const unlinked = queries.filter((query) => query.includes('FROM inference_requests') && query.includes('r.message_seq IS NULL'));
		expect(unlinked).toHaveLength(1);
		const plan = storage.database.prepare(`EXPLAIN QUERY PLAN ${unlinked[0]}`).all() as Array<{ detail: string }>;
		expect(plan.some((row) => row.detail.includes('USING INDEX inference_requests_unlinked'))).toBe(true);
		expect(plan.some((row) => row.detail.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
	});

	it('keeps structured provider status and error type', () => {
		expect(agentLogFailure(new ProviderRequestError(429, 'test', 'https://example.test', 'Refused', { providerError: { kind: 'provider_error', status: 429, errorType: 'rate_limit' } }))).toMatchObject({ kind: 'provider_error', status: 429, errorType: 'rate_limit' });
	});
});
