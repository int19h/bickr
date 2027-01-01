import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loopMessageLogChunkLength, runtimeStoredJsonInlineByteLimit, runtimeStoredValueByteLimit } from '../constants';
import { AgentLogStore } from './agent-log-store';
import { BotRuntime } from './bot-runtime';
import { RuntimeEventsStore } from './events';
import { attachToolResultView } from './result-messages';
import { failureResultView } from './tool-result-views';
import { RuntimeMessageStore } from './message-store';
import { testResultContext } from './result-render-context.test-support';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

describe('large runtime JSON', () => {
	let storage: RuntimeTestStorage;
	beforeEach(() => { storage = createRuntimeTestStorage(); });
	afterEach(() => storage.database.close());

	const large = '界'.repeat(loopMessageLogChunkLength - '{"content":"'.length - 1) + '😀'.repeat(runtimeStoredJsonInlineByteLimit / 4);
	const counts = () => storage.sql.exec<{ parents: number; largest: number }>(
		'SELECT count(DISTINCT value_id) AS parents, max(length(CAST(text AS BLOB))) AS largest FROM runtime_json_chunks',
	).one();

	it('keeps exactly 4 MiB of UTF-8 inline and splits a value one byte larger', () => {
		const events = new RuntimeEventsStore(storage);
		const overhead = '{"content":""}'.length;
		const emojiCount = Math.floor((runtimeStoredJsonInlineByteLimit - overhead) / 4);
		const content = '😀'.repeat(emojiCount) + 'a'.repeat(runtimeStoredJsonInlineByteLimit - overhead - 4 * emojiCount);
		const event = events.appendEvent('run', 'assistant_message', { content });
		const readRaw = () => storage.sql.exec<{ payload_json: string }>('SELECT payload_json FROM events WHERE seq = ?', event.seq).one().payload_json;
		expect(counts().parents).toBe(0);
		expect(JSON.parse(readRaw()).content === content).toBe(true);
		events.replaceEventPayload(event, { content: `${content}a` });
		expect(counts().parents).toBe(1);
		expect(events.eventsAfter(0)[0]?.payload).toEqual({ content: `${content}a` });
	});

	it('round trips split Unicode and removes only replaced or deleted values', () => {
		const events = new RuntimeEventsStore(storage);
		const messages = new RuntimeMessageStore(storage);
		const event = events.appendEvent('run', 'assistant_message', { content: large });
		const row = messages.appendLoopMessage(testResultContext, 'run', { role: 'assistant', content: large }, 'provider_response');
		expect(counts().parents).toBe(2);
		expect(counts().largest).toBeLessThanOrEqual(runtimeStoredValueByteLimit);
		expect(events.eventsAfter(0)[0]?.payload).toEqual({ content: large });
		expect(messages.loopMessagesAfter(testResultContext, 0)[0]?.message.content).toBe(large);
		expect(() => storage.transactionSync(() => {
			events.replaceEventPayloadWithoutBroadcast(event, { content: large + ' changed' });
			throw new Error('rollback');
		})).toThrow('rollback');
		expect(events.eventsAfter(0)[0]?.payload).toEqual({ content: large });
		events.replaceEventPayload(event, { content: 'short' });
		expect(counts().parents).toBe(1);
		messages.softDeleteLoopMessage(row.seq);
		expect(counts().parents).toBe(1);
		storage.sql.exec('DELETE FROM loop_messages WHERE seq = ?', row.seq);
		expect(counts().parents).toBe(0);
	});

	it('stores a failure view and its display event independently of the call ID', () => {
		const events = new RuntimeEventsStore(storage);
		const messages = new RuntimeMessageStore(storage);
		const args = { targets: [{ username: 'one', reason: { lang: 'en', text: large } }] };
		const failure = { ok: false as const, code: 'bad_request' as const, toolName: 'follow_profile', message: 'Rejected', args };
		const view = failureResultView(failure, testResultContext.text, { message: { kind: 'literal', value: failure.message } });
		const event = events.appendEvent('run', 'tool_result', { name: failure.toolName, args, result: failure });
		const row = messages.appendLoopMessage(testResultContext, 'run',
			attachToolResultView({ role: 'tool', tool_call_id: 'call' }, view), 'tool_failure', 'complete', { displayEventSeq: event.seq });
		expect(counts().parents).toBe(2);
		const stored = messages.loopMessageRow(row.seq)!;
		expect(JSON.parse(stored.tool_result_view_json!)).toEqual(JSON.parse(JSON.stringify(view)));
		expect(JSON.parse(stored.display_event_payload_json!)).toEqual(event.payload);
		storage.database.exec('DELETE FROM loop_messages; DELETE FROM events;');
		expect(counts().parents).toBe(0);
	});

	it('keeps a large pending call dispatched and settles only once', () => {
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] } });
		const tool = { id: 'one', type: 'function', function: { name: 'view_profiles', arguments: '{}' } };
		runtime.setPendingTool(testResultContext.text, 'run', tool, {}, { role: 'assistant', content: large }, null, { id: 'request', eventSeq: 1 });
		runtime.markPendingToolDispatched('run', tool.id);
		expect(counts().parents).toBe(1);
		runtime.settlePendingTool(testResultContext, 'run');
		runtime.settlePendingTool(testResultContext, 'run');
		const rows = new RuntimeMessageStore(storage).loopMessagesAfter(testResultContext, 0);
		expect(rows.map(row => row.role)).toEqual(['assistant', 'tool']);
		expect(rows[0]?.message.content).toBe(large);
		expect(new RuntimeEventsStore(storage).eventsAfter(0)[0]?.payload).toMatchObject({ outcome: 'unknown' });
		expect(counts().parents).toBe(1);
	});

	it('keeps large session and pending-attempt diagnostics and preserves a settled attempt', () => {
		const log = new AgentLogStore(storage);
		const sessionId = log.startSession('run', { kind: 'manual' });
		const request = log.begin({ runId: 'run', eventSeq: 1, purpose: 'compaction', sessionId });
		const attempt = log.startAttempt(request, '{}');
		const other = log.begin({ runId: 'run', eventSeq: 2, purpose: 'loop' });
		const interrupted = log.startAttempt(other, '{}');
		log.settle(interrupted, { kind: 'interrupted', response: large });
		const error = { kind: 'runtime_error' as const, message: large };
		log.failPending('run', error);
		expect(log.completedResponse(interrupted)).toBe(large);
		expect(log.sessionOutcome(sessionId)?.outcome).toEqual({ kind: 'failed', error });
		expect(log.session(sessionId).outcome).toEqual({ kind: 'failed', error });
		expect(log.summary(request).failures).toEqual([{ attemptId: attempt, outcome: error }]);
		expect(log.request(request).attempts[0]?.outcome).toEqual(error);
		expect(counts().parents).toBe(1);
		log.clear();
		expect(counts().parents).toBe(0);
	});
});
