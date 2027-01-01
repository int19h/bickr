import { env, runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { providerResponseBodyMaxBytes, runtimeStoredJsonInlineByteLimit } from '../workers/agent-runtime/src/constants';
import { RuntimeEventsStore } from '../workers/agent-runtime/src/runtime/events';
import { AgentLogStore } from '../workers/agent-runtime/src/runtime/agent-log-store';
import { RuntimeMessageStore } from '../workers/agent-runtime/src/runtime/message-store';
import { testResultContext } from '../workers/agent-runtime/src/runtime/result-render-context.test-support';
import { attachToolResultView } from '../workers/agent-runtime/src/runtime/result-messages';
import { failureResultView } from '../workers/agent-runtime/src/runtime/tool-result-views';
import { createProviderSanitize } from '../workers/agent-runtime/src/provider/sanitize';
import * as args from '../workers/agent-runtime/src/runtime/tool-args';
import { runtimeRecord } from '../workers/agent-runtime/src/runtime/bot-runtime';

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

it('stores a tool result with two large inline columns in the same SQLite row', async () => {
	await runInDurableObject(namespace.getByName('inline-row-size'), (_instance, state) => {
		// Typed rows keep just the call ID in message_json. The ID comes from the
		// bounded provider response, while normalization can enlarge the failure view.
		const callId = 'x'.repeat(providerResponseBodyMaxBytes - 1_000);
		const view = failureResultView({ ok: false, code: 'bad_request', toolName: 'follow_profile', message: 'Rejected', args: {} },
			testResultContext.text, { message: { kind: 'literal', value: '' } });
		view.message = { kind: 'literal', value: 'a'.repeat(runtimeStoredJsonInlineByteLimit - JSON.stringify(view).length) };
		const messages = new RuntimeMessageStore(state.storage);
		const row = messages.appendLoopMessage(testResultContext, 'run',
			attachToolResultView({ role: 'tool', tool_call_id: callId }, view), 'tool_failure');
		const sizes = state.storage.sql.exec<{ message_bytes: number; view_bytes: number }>(
			`SELECT length(CAST(message_json AS BLOB)) AS message_bytes,
			        length(CAST(tool_result_view_json AS BLOB)) AS view_bytes
			 FROM loop_messages WHERE seq = ?`, row.seq,
		).one();
		expect(sizes.message_bytes).toBeGreaterThan(1_900_000);
		expect(sizes.view_bytes).toBe(runtimeStoredJsonInlineByteLimit);
		expect(sizes.message_bytes + sizes.view_bytes).toBeLessThan(8_000_000);
		expect(messages.loopMessageRow(row.seq)?.tool_result_view_json === JSON.stringify(view)).toBe(true);
	});
}, 30000);

it('recovers a staged interrupted response with overlapping legacy follow targets', async () => {
	await runInDurableObject(namespace.getByName('size-probe'), (instance, state) => {
		const sanitize = createProviderSanitize({
			...args, runtimeRecord,
			stringValue: x => typeof x === 'string' ? x.trim() : undefined,
			safeContextText: (x, n) => x.slice(0, n),
		});
		// Removing a duplicate target expands the second call's shared reason
		// into one copy for each remaining target. The wire input is all ASCII.
		const usernames = Array.from({ length: 32 }, (_, i) => 'person' + i);
		const toolCalls = [['person0'], usernames].map((names, i) => ({
			type: 'function' as const, id: 'call' + i,
			function: {
				name: 'follow_profile',
				arguments: JSON.stringify({ usernames: names, reason: { lang: 'en', text: i ? 'a'.repeat(310_000) : 'interesting' } }),
			},
		}));
		const wire = 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls.map((call, index) => ({ ...call, index })) } }] }) + '\n\ndata: [DONE]\n\n';
		const response = sanitize.sanitizeProviderResponseToolCalls({ content: '', reasoning: '', reasoningDetails: [], toolCalls }).response;
		const message = sanitize.providerResponseMessageForHistory(response)!;
		const raw = JSON.stringify({ message });
		expect(wire.length).toBeLessThan(providerResponseBodyMaxBytes);
		expect(raw.length).toBeGreaterThan(8 * 1024 * 1024);
		const log = new AgentLogStore(state.storage);
		const requestId = log.begin({ runId: 'run', eventSeq: 1, purpose: 'loop' });
		const attemptId = log.startAttempt(requestId, '{}');
		log.settle(attemptId, { kind: 'interrupted', response: raw });
		log.finish(requestId, 'succeeded');
		// Stage the journal exactly as the previous release did.
		state.storage.sql.exec("INSERT INTO runtime_state (key, value_json) VALUES ('pending_response_v1', ?)", JSON.stringify({
			kind: 'provider_response', runId: 'run', requestId, eventSeq: 1, attemptId, assistantSeq: null, pendingCallIds: ['call0', 'call1'],
		}));
		const runtime = instance as unknown as { settlePendingTool(context: typeof testResultContext, id: string): void };
		state.storage.transactionSync(() => runtime.settlePendingTool(testResultContext, 'run'));
		state.storage.transactionSync(() => runtime.settlePendingTool(testResultContext, 'run'));
		const rows = new RuntimeMessageStore(state.storage).activeLoopMessageRows();
		expect(rows.map(row => row.role)).toEqual(['assistant', 'tool', 'tool']);
		expect(rows.slice(1).map(row => JSON.parse(row.message_json).tool_call_id)).toEqual(['call0', 'call1']);
		expect(JSON.stringify({ message: JSON.parse(rows[0]!.message_json) }) === raw).toBe(true);
		expect(log.completedResponse(attemptId) === raw).toBe(true);
		expect(log.responsePublication('run')).toBeNull();
		const events = new RuntimeEventsStore(state.storage).eventsAfter(0);
		const last = events.at(-1)?.payload as { arguments: string };
		expect(last.arguments === response.toolCalls[1]!.function.arguments).toBe(true);
	});
}, 30000);
