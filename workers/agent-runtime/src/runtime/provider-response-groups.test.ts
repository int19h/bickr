import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { compactionRowSelectionForEstimatedBudget } from '../compaction/selection';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, LoopMessageGroupEntry, ToolCall } from '../types';
import { AgentLogStore } from './agent-log-store';
import { RuntimeMessageStore } from './message-store';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';
import { BotRuntime } from './bot-runtime';
import { sanitizeProviderMessagesForRequest } from '../provider/sanitize';
import { unknownToolOutcomeMessage } from './tool-recovery';

const reasoning = [{ type: 'reasoning.encrypted', data: 'opaque-signed-provider-block', format: 'anthropic-claude-v1', index: 0 }];
const call = (id: string): ToolCall => ({ id, type: 'function', function: { name: 'view_profiles', arguments: '{}' } });
function pair(id: string, failed = false): [LoopMessageGroupEntry, LoopMessageGroupEntry] {
	return [
		{ runId: 'run', origin: 'provider_response', status: 'complete', message: { role: 'assistant', content: 'I will read both profiles.', reasoning_details: reasoning, tool_calls: [call(id)] } },
		{ runId: 'run', origin: failed ? 'tool_failure' : 'tool_result', status: 'complete', message: { role: 'tool', tool_call_id: id, content: failed ? '{"error":"not found"}' : '{}' } },
	];
}

describe('provider response groups', () => {
	let storage: RuntimeTestStorage;
	let store: RuntimeMessageStore;
	beforeEach(() => { storage = createRuntimeTestStorage(); store = new RuntimeMessageStore(storage); });
	afterEach(() => storage.database.close());

	it.each([false, true])('extends one response without duplicating encrypted reasoning (first result failed=%s)', (failed) => {
		const broadcasts = vi.fn();
		store = new RuntimeMessageStore(storage, broadcasts);
		const first = store.appendProviderToolResult(testResultContext, ...pair('first', failed), null);
		const extended = store.appendProviderToolResult(testResultContext, ...pair('second'), first.seq);
		const messages = store.loopMessagesAfter(testResultContext, 0).map((row) => row.message);
		expect(messages.map((message) => message.role)).toEqual(['assistant', 'tool', 'tool']);
		expect(messages[0]?.tool_calls?.map((tool) => tool.id)).toEqual(['first', 'second']);
		expect(messages[0]?.reasoning_details).toEqual(reasoning);
		expect(sanitizeProviderMessagesForRequest(messages, { kind: 'replay_all' })[0]?.reasoning_details).toEqual(reasoning);
		expect(extended.seq).toBe(first.seq);
		expect(extended.tokenEstimate).toBeGreaterThan(first.tokenEstimate);
		expect(broadcasts.mock.calls.filter(([row]) => row.seq === first.seq)).toHaveLength(2);
		const logs = store.loopMessageLogsForSeq(testResultContext, first.seq);
		expect(logs.message.message.tool_calls).toHaveLength(2);
	});

	it('never separates a multi-call response from either result at a compaction budget boundary', () => {
		store.appendLoopMessage(testResultContext, 'earlier', { role: 'assistant', content: 'Older memory.' }, 'provider_response');
		const first = store.appendProviderToolResult(testResultContext, ...pair('first'), null);
		store.appendProviderToolResult(testResultContext, ...pair('second'), first.seq);
		store.appendLoopMessage(testResultContext, 'later', { role: 'user', content: 'New visit.' }, 'synthetic_context');
		const rows = store.loopMessagesAfter(testResultContext, 0).map((message) => ({ row: { seq: message.seq, origin: message.origin, message_json: JSON.stringify(message.message) }, contextTokens: 1000 }));
		const selected = compactionRowSelectionForEstimatedBudget(rows, 2500, { requireMinimumSelectedTokens: false }).rows;
		expect(selected.map((row) => row.seq)).toEqual([1]);
	});

	it('rejects extension across a new environmental message without changing history', () => {
		const first = store.appendProviderToolResult(testResultContext, ...pair('first'), null);
		store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'New context.' }, 'synthetic_context');
		const before = store.loopMessagesAfter(testResultContext, 0);
		expect(() => store.appendProviderToolResult(testResultContext, ...pair('second'), first.seq)).toThrow('contiguous');
		expect(store.loopMessagesAfter(testResultContext, 0)).toEqual(before);
	});

	it('rolls back a new assistant and tool group, logs, and broadcasts on a write failure', () => {
		const broadcast = vi.fn();
		store = new RuntimeMessageStore(storage, broadcast);
		storage.database.exec("CREATE TRIGGER fail_tool BEFORE INSERT ON loop_messages WHEN NEW.role = 'tool' BEGIN SELECT RAISE(ABORT, 'tool write failed'); END");
		expect(() => store.appendLoopMessageGroup(testResultContext, pair('first'))).toThrow('tool write failed');
		expect(store.loopMessagesAfter(testResultContext, 0)).toEqual([]);
		expect(storage.database.prepare('SELECT COUNT(*) AS count FROM loop_message_logs').get()).toMatchObject({ count: 0 });
		expect(broadcast).not.toHaveBeenCalled();
	});

	it('rolls back assistant expansion, logs, and pending cleanup if result persistence fails', () => {
		const first = store.appendProviderToolResult(testResultContext, ...pair('first'), null);
		storage.database.prepare("INSERT INTO runtime_state VALUES ('pending_tool_v3', ?)").run(JSON.stringify({ runId: 'run' }));
		const original = store.insertLoopMessage.bind(store);
		vi.spyOn(store, 'insertLoopMessage').mockImplementation((context, input) => {
			if (input.message.tool_call_id === 'second') throw new Error('fault during result insert');
			return original(context, input);
		});
		const before = store.loopMessageLogsForSeq(testResultContext, first.seq);
		expect(() => store.appendProviderToolResult(testResultContext, ...pair('second'), first.seq)).toThrow('fault during result insert');
		expect(store.loopMessageLogsForSeq(testResultContext, first.seq)).toEqual(before);
		expect(storage.database.prepare("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3'").get()).toBeDefined();
	});

	it.each([null, 'existing'] as const)('clears the current journal with a successful result (group=%s)', (group) => {
		const first = group ? store.appendProviderToolResult(testResultContext, ...pair('first'), null) : null;
		storage.database.prepare("INSERT INTO runtime_state VALUES ('pending_tool_v3', ?)").run(JSON.stringify({ runId: 'run' }));
		store.appendProviderToolResult(testResultContext, ...pair('second'), first?.seq ?? null);
		expect(storage.database.prepare("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3'").get()).toBeUndefined();
	});

	it.each([false, true])('recovers an interrupted tool with original reasoning exactly once (existing group=%s)', (existing) => {
		const first = existing ? store.appendProviderToolResult(testResultContext, ...pair('first'), null) : null;
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage, getWebSockets: () => [] }, appendEvent: vi.fn(),
		});
		const assistant: ChatMessage = { role: 'assistant', reasoning_details: reasoning, tool_calls: [call('first'), call('second')] };
		runtime.setPendingTool(botText('en'), 'run', call('second'), {}, assistant, first?.seq ?? null, { id: 'request', eventSeq: 1 });
		runtime.markPendingToolDispatched('run', 'second');
		runtime.settlePendingTool(testResultContext, 'run');
		runtime.settlePendingTool(testResultContext, 'run');
		const messages = store.loopMessagesAfter(testResultContext, 0).map((row) => row.message);
		expect(messages.filter((message) => message.role === 'assistant')).toHaveLength(1);
		expect(messages[0]?.reasoning_details).toEqual(reasoning);
		expect(messages.at(-1)?.tool_call_id).toBe('second');
		expect(messages.at(-1)?.content).toBe(unknownToolOutcomeMessage(botText('en'), 'view_profiles'));
		expect(messages).toHaveLength(existing ? 3 : 2);
		expect(storage.database.prepare("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3'").get()).toBeUndefined();
	});

	it.each(['staged here', 'base journal'] as const)('publishes a 400 KB response exactly once from a %s', (source) => {
		const logs = new AgentLogStore(storage);
		const requestId = logs.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
		const attemptId = logs.startAttempt(requestId, '{}');
		const message: ChatMessage = { role: 'assistant', content: 'a'.repeat(200_000), reasoning: 'b'.repeat(200_000) };
		const publication = {
			kind: 'provider_response' as const, runId: 'run', requestId, eventSeq: 1, attemptId,
			assistantSeq: null, pendingCallIds: [] as string[],
		};
		if (source === 'base journal') {
			// This is the shape a completed base release used before a watchdog recovered it.
			message.tool_calls = [call('pending')];
			publication.pendingCallIds = ['pending'];
			storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('pending_response_v1', ?)", JSON.stringify(publication));
			storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('pending_tool_v3', ?)", JSON.stringify({
				kind: 'provider_group', instructionLocale: 'en', stage: 'reading', runId: 'run',
				toolCall: call('pending'), args: {}, assistant: message, assistantSeq: null, requestId, requestEventSeq: 1,
			}));
		} else {
			logs.stageResponsePublication(publication);
		}
		const completed = JSON.stringify({ message });
		logs.settle(attemptId, { kind: 'success', response: completed });
		logs.finish(requestId, 'succeeded');
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] } });
		storage.transactionSync(() => runtime.settlePendingTool(testResultContext, 'run'));
		storage.transactionSync(() => runtime.settlePendingTool(testResultContext, 'run'));
		const rows = store.activeLoopMessageRows();
		expect(rows.map(row => row.role)).toEqual(source === 'base journal' ? ['assistant', 'tool'] : ['assistant']);
		expect(JSON.parse(rows[0]!.message_json)).toEqual(message);
		expect(logs.completedResponse(attemptId)).toBe(completed);
		expect(logs.responsePublication('run')).toBeNull();
		expect(storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'pending_tool_v3'").toArray()).toEqual([]);
	});

	it('extends a large assistant row without changing its content or reasoning', () => {
		const [assistant, result] = pair('first');
		assistant.message.content = 'a'.repeat(200_000);
		assistant.message.reasoning = 'b'.repeat(200_000);
		const first = store.appendProviderToolResult(testResultContext, assistant, result, null);
		store.appendProviderToolResult(testResultContext, ...pair('second'), first.seq);
		expect(store.activeLoopMessageRows().map(row => row.role)).toEqual(['assistant', 'tool', 'tool']);
		expect(JSON.parse(store.loopMessageRow(first.seq)!.message_json)).toMatchObject({
			content: assistant.message.content, reasoning: assistant.message.reasoning, tool_calls: [call('first'), call('second')],
		});
	});

	it('rolls back request linking with a failed recovery write', () => {
		const logs = new AgentLogStore(storage);
		const id = logs.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
		logs.settle(logs.startAttempt(id, '{}'), { kind: 'success', response: 'Reply' });
		logs.finish(id, 'succeeded');
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] } });
		runtime.setPendingTool(botText('en'), 'run', call('pending'), {}, { role: 'assistant', content: 'Reply' }, null, { id, eventSeq: 1 });
		storage.database.exec("CREATE TRIGGER fail_recovery BEFORE INSERT ON loop_messages WHEN NEW.role = 'tool' BEGIN SELECT RAISE(ABORT, 'recovery failed'); END");
		expect(() => runtime.settlePendingTool(testResultContext, 'run')).toThrow('recovery failed');
		expect(logs.request(id).messageSeq).toBeNull();
		expect(store.activeLoopMessageRows()).toEqual([]);
		expect(storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'pending_tool_v3'").toArray()).toHaveLength(1);
		storage.database.exec('DROP TRIGGER fail_recovery');
		runtime.settlePendingTool(testResultContext, 'run');
		const row = store.loopMessagesAfter(testResultContext, 0)[0]!;
		expect(logs.requestForMessage(row.seq)?.id).toBe(id);
	});

	it('settles legacy pending calls once without inventing provider reasoning', () => {
		storage.database.prepare("INSERT INTO runtime_state VALUES ('pending_tool_v1', ?)").run(JSON.stringify({ runId: 'run', toolCall: call('legacy'), args: {} }));
		const runtime = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] }, appendEvent: vi.fn() });
		runtime.settlePendingTool(testResultContext, 'run');
		runtime.settlePendingTool(testResultContext, 'run');
		const messages = store.loopMessagesAfter(testResultContext, 0).map((row) => row.message);
		expect(messages).toHaveLength(2);
		expect(messages[0]?.reasoning).toBeUndefined();
		expect(messages[0]?.reasoning_details).toBeUndefined();
	});

	it.each(['prepared', 'reading', 'dispatched'] as const)('recovers a %s call in the current language after a new runtime instance', (stage) => {
		const original = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] }, appendEvent: vi.fn() });
		const text = botText('ja');
		const assistant: ChatMessage = { role: 'assistant', content: 'Authored {{opaque}} reasoning.', reasoning_details: reasoning };
		original.setPendingTool(text, 'run', call('native'), {}, assistant, null, { id: 'request', eventSeq: 1 });
		if (stage === 'dispatched') original.markPendingToolDispatched('run', 'native');
		if (stage === 'reading') original.markPendingToolReading('run', 'native');
		// Recovery receives the current language through its explicit context.
		const restarted = Object.assign(Object.create(BotRuntime.prototype), { state: { storage, getWebSockets: () => [] }, appendEvent: vi.fn() });
		restarted.settlePendingTool({ ...testResultContext, text: botText('fr') }, 'run');
		restarted.settlePendingTool({ ...testResultContext, text: botText('fr') }, 'run');
		const messages = store.loopMessagesAfter({ ...testResultContext, text: botText('fr') }, 0).map((row) => row.message);
		expect(messages).toHaveLength(2);
		expect(messages[0]?.content).toBe(assistant.content);
		expect(messages[0]?.reasoning_details).toEqual(reasoning);
		const outcome = messages[1]?.content;
		expect(outcome).toEqual(stage === 'prepared'
			? botText('fr').format('recovery.notDispatched')
			: stage === 'reading' ? botText('fr').format('recovery.interrupted')
			: unknownToolOutcomeMessage(botText('fr'), 'view_profiles'));
		expect(storage.database.prepare("SELECT value_json FROM runtime_state WHERE key = 'pending_tool_v3'").get()).toBeUndefined();
	});
});
