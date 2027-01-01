import { unknownToolOutcomeMessage } from '../workers/agent-runtime/src/runtime/tool-recovery';
import { testResultContext } from '../workers/agent-runtime/src/runtime/result-render-context.test-support';
import { attachToolResultView, renderStoredLoopMessage } from "../workers/agent-runtime/src/runtime/result-messages";
import { env } from 'cloudflare:workers';
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { botById, rawBotById } from '@bickr/shared/repository';
import { ExclusiveOperationQueue } from '@bickr/shared/exclusive-operation-queue';
import { ownerFacingCompactionOutputLimitMessage } from '@bickr/shared/runtime-errors';
import type { D1DatabaseLike } from '@bickr/shared/storage';
import { resultViewBase } from '../workers/agent-runtime/src/runtime/tool-result-views';
import { RunLiveness, runInactivityMs } from '../workers/agent-runtime/src/runtime/run-liveness';
import { botText, type BotText } from '../workers/agent-runtime/src/localization';
import type { BotInferenceSubmissionMessage, BotRuntimeEvent, BotRuntimeEventType, BotRuntimeStatus } from '@bickr/shared/model';
import type { AdmittedTick, RuntimeBotDocument, TickOptions, TickRunResult } from '../workers/agent-runtime/src/types';
import { PersistentCompactionReductionFailureError, ProviderCompactionOutputLimitError, ProviderOutputLimitError, ProviderRequestError } from '../workers/agent-runtime/src/errors';
import { handleAgentRuntimeRequest } from '../workers/agent-runtime/src/routes';
import { recordD1Calls } from './helpers/d1-call-boundary';
import { d1OverloadMessage } from './helpers/visit-recorder';
import { d1OverloadReadRetry, withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { authCookie, createBotForTest, seedWorld, testEnv } from './helpers/index-harness';

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
type InspectRuntime = {
	withRunExecution<T>(runId: string, signal: AbortSignal, operation: () => T): T;
	env: { BICKR_D1: D1DatabaseLike; USER_BOTS?: object };
	admitTick(botId: string, trigger: 'manual', options: object): Promise<{ admitted: boolean; result?: { kind: string; run?: { status: string } } }>;
	effectiveProviderSettings: () => Promise<object>;
	runAdmittedTick(botId: string, trigger: 'manual', options: TickOptions, admitted: AdmittedTick): Promise<TickRunResult>;
	runProviderLoop(): Promise<unknown>;
	readStatus(botId: string): Promise<BotRuntimeStatus>;
	activeRunId: string | null;
	activeAbortController: AbortController | null;
	renewProgressLease(botId: string, runId: string, signal: AbortSignal): Promise<void>;
	recoverStaleRun(botId: string): Promise<unknown>;
	appendEvent(runId: string, type: BotRuntimeEventType, payload: unknown): BotRuntimeEvent;
	broadcastProviderDelta(runId: string, seq: number, payload: object): void;
	finalizeRun(_context: typeof testResultContext, runId: string, type: 'tick_failed', payload: object): Promise<boolean>;
	stopTick(botId: string): Promise<{ kind: string }>;
	clearRuntimeStorage(botId: string): Promise<{ clearedAt: string }>;
	botWithCurrentRuntimeBudget(bot: RuntimeBotDocument): Promise<RuntimeBotDocument>;
	setPendingTool(text: BotText, runId: string, call: { id: string; type: 'function'; function: { name: string; arguments: string } }, args: Record<string, unknown>, assistant: BotInferenceSubmissionMessage, assistantSeq: number | null, request: { id: string; eventSeq: number }): void;
	markPendingToolDispatched(runId: string, toolCallId: string): void;
};

async function running(handle: string) {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const bot = await createBotForTest(cookie, handle, { enabled: true });
	const { revision } = await rawBotById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
	const runId = crypto.randomUUID();
	await testEnv.BICKR_D1.prepare(`UPDATE bot_runtime_index SET status = 'running', active_run_id = ?, active_run_trigger = 'spotlight', lease_expires_at = ? WHERE bot_id = ?`)
		.bind(runId, new Date(Date.now() + runInactivityMs).toISOString(), bot.id).run();
	const stub = namespace.get(namespace.idFromName(bot.id));
	await runInDurableObject(stub, async (instance, state) => {
		await new RunLiveness(state.storage).begin({ botId: bot.id, runId, trigger: 'spotlight', intervalMs: 60_000, claimToken: null, failureIdentity: { participantRevision: revision } });
		const runtime = instance as unknown as InspectRuntime;
		runtime.activeRunId = runId;
		runtime.activeAbortController = new AbortController();
	});
	return { bot, runId, stub };
}

describe('runtime liveness in a real SQLite Durable Object', () => {
	it('checks every time and renews at each full minute of progress in a 150-second visit', async () => {
		const { bot, stub, runId } = await running('lease-progress');
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			const journal = new RunLiveness(state.storage);
			const start = Date.now();
			const original = runtime.env;
			const { binding, calls } = recordD1Calls(original.BICKR_D1);
			runtime.env = { ...original, BICKR_D1: binding };
			try {
				// The fixture starts with no in-memory claim acknowledgement.
				for (const elapsed of [0, 59_999, 60_000, 119_999, 120_000, 150_000]) {
					journal.progress(runId, start + elapsed);
					await runtime.renewProgressLease(bot.id, runId, runtime.activeAbortController!.signal);
				}
				expect(calls.map(call => call.method)).toEqual(['run', 'first', 'run', 'first', 'run', 'first']);
				expect(calls.filter(call => call.method === 'run').map(call => call.queries[0]!.bindings[0]))
					.toEqual([0, 60_000, 120_000].map(offset => new Date(start + offset + runInactivityMs).toISOString()));
			} finally {
				runtime.env = original;
			}
		});
	});

	it('keeps a healthy journal through restart despite an expired D1 lease and writes on the next check', async () => {
		const { bot, stub, runId } = await running('lease-restart');
		await runInDurableObject(stub, async instance => {
			const runtime = instance as unknown as InspectRuntime;
			await runtime.renewProgressLease(bot.id, runId, runtime.activeAbortController!.signal);
		});
		await evictDurableObject(stub);
		await testEnv.BICKR_D1.prepare('UPDATE bot_runtime_index SET lease_expires_at = ? WHERE bot_id = ?')
			.bind(new Date(Date.now() - 1).toISOString(), bot.id).run();
		await runInDurableObject(stub, async instance => {
			const runtime = instance as unknown as InspectRuntime;
			expect(await runtime.recoverStaleRun(bot.id)).toMatchObject({ kind: 'current', runId });
			expect(await runtime.admitTick(bot.id, 'manual', {})).toMatchObject({
				admitted: false, result: { run: { runId, status: 'already_running' } },
			});
			// Eviction drops the executor. Recreate only the fixture's local
			// execution state to exercise the first check with a cold cache.
			expect(runtime.activeRunId).toBeNull();
			runtime.activeRunId = runId;
			runtime.activeAbortController = new AbortController();
			const original = runtime.env;
			const { binding, calls } = recordD1Calls(original.BICKR_D1);
			runtime.env = { ...original, BICKR_D1: binding };
			try {
				await runtime.renewProgressLease(bot.id, runId, runtime.activeAbortController.signal);
				await runtime.renewProgressLease(bot.id, runId, runtime.activeAbortController.signal);
				expect(calls.map(call => call.method)).toEqual(['run', 'first']);
			} finally {
				runtime.env = original;
			}
		});
	});

	it('uses active-run events and meaningful streaming, excluding injections and retries', async () => {
		const { stub, runId } = await running('liveness-progress');
		await runInDurableObject(stub, (instance, state) => {
			const journal = new RunLiveness(state.storage);
			const current = journal.read()!;
			if (current.kind !== 'active') throw new Error('Expected active run');
			journal.write({ ...current, lastProgressAt: 1000 });
			const runtime = instance as unknown as InspectRuntime;
			runtime.appendEvent('injection', 'thought_injected', { text: 'another spotlight' });
			runtime.appendEvent(runId, 'provider_retry', {});
			expect(journal.read()).toMatchObject({ lastProgressAt: 1000 });
			runtime.appendEvent(runId, 'tool_result', { result: { ok: true } });
			expect(journal.read()).toMatchObject({ lastProgressAt: expect.any(Number) });
			const time = journal.read();
			if (time?.kind !== 'active') throw new Error('Expected active');
			expect(time.lastProgressAt).toBeGreaterThan(1000);
			journal.write({ ...current, lastProgressAt: 1000 });
			runtime.broadcastProviderDelta(runId, 1, { kind: 'content', text: 'thinking' });
			expect(journal.read()).not.toMatchObject({ lastProgressAt: 1000 });
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await runInDurableObject(stub, (_, state) => {
			expect(new RunLiveness(state.storage).read()?.kind).toBe('active');
		});
	});

	it('stops the compaction budget refresh before a second read after erasure', async () => {
		const { stub, bot, runId } = await running('budget-refresh-overlap');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const participant = { ...document, text: botText('en') };
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			const original = runtime.env;
			const firstRead = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const { binding, calls } = recordD1Calls(original.BICKR_D1, async ({ method, queries }) => {
				if (calls.length === 1 && method === 'all' && queries[0]?.sql.includes('WITH RECURSIVE chain(bot_id, depth)')) {
					firstRead.resolve();
					await resume.promise;
				}
			});
			runtime.env = { ...original, BICKR_D1: binding };
			const refresh = runtime.withRunExecution(runId, runtime.activeAbortController!.signal, () => runtime.botWithCurrentRuntimeBudget(participant))
				.catch((error: unknown) => error);
			try {
				await Promise.race([firstRead.promise, refresh]);
				expect(calls).toHaveLength(1);
				expect(await runtime.stopTick(bot.id)).toMatchObject({ kind: 'stopped' });
				const { clearedAt } = await runtime.clearRuntimeStorage(bot.id);
				expect(state.storage.sql.exec("SELECT key FROM runtime_state WHERE key = 'runtime_storage_cleared_at'").toArray()).toHaveLength(1);
				await original.BICKR_D1.prepare('UPDATE bots_index SET deleted_at = ? WHERE bot_id = ?').bind(clearedAt, bot.id).run();
				const beforeResume = calls.length;
				resume.resolve();
				const outcome = await refresh;
				expect(calls.slice(beforeResume)).toEqual([]);
				expect(outcome).toMatchObject({ name: 'TickStoppedError' });
			} finally {
				resume.resolve();
				await refresh;
				runtime.env = original;
			}
		});
	});

	it('ends the overload backoff of a default-binding read when Stop aborts the run', async () => {
		const { stub, bot, runId } = await running('budget-refresh-backoff');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const participant = { ...document, text: botText('en') };
		await runInDurableObject(stub, async instance => {
			const runtime = instance as unknown as InspectRuntime;
			const original = runtime.env;
			// Only the visit's first participant read meets overload. Stop's own reads and release still reach D1.
			let refused = false;
			const { binding, calls } = recordD1Calls(original.BICKR_D1, async ({ queries }) => {
				if (refused || !queries[0]?.sql.includes('WITH RECURSIVE chain(bot_id, depth)')) return;
				refused = true;
				throw new Error(d1OverloadMessage);
			});
			const reads = () => calls.filter(call => call.queries[0]?.sql.includes('WITH RECURSIVE chain(bot_id, depth)'));
			const waiting = Promise.withResolvers<void>();
			const waitSignals: (AbortSignal | undefined)[] = [];
			// The backoff ends only on abort, so a read without the run's signal never settles.
			const sleep = (_ms: number, signal?: AbortSignal) => {
				waitSignals.push(signal);
				waiting.resolve();
				return new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
			};
			runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(binding as unknown as D1Database, { sleep, random: () => 0 }) as unknown as D1DatabaseLike };
			// The read builds its bindings with no explicit signal.
			const refresh = runtime.withRunExecution(runId, runtime.activeAbortController!.signal, () => runtime.botWithCurrentRuntimeBudget(participant))
				.catch((error: unknown) => error);
			try {
				await waiting.promise;
				expect(reads()).toHaveLength(1);
				expect(waitSignals[0]).toBe(runtime.activeAbortController!.signal);
				expect(await runtime.stopTick(bot.id)).toMatchObject({ kind: 'stopped' });
				const outcome = await Promise.race([refresh, new Promise(resolve => setTimeout(() => resolve('still waiting'), 2_000))]);
				expect(outcome).not.toBe('still waiting');
				// The abort ends the wait with no further attempt, and the visit gets no fallback.
				expect(outcome).not.toBe(participant);
				expect(outcome).toMatchObject({ name: expect.stringMatching(/TickStoppedError|AbortError/) });
			} finally {
				runtime.env = original;
			}
		});
	});

	it('keeps the cached compaction budget when the participant lookup fails during a live visit', async () => {
		const { stub, bot, runId } = await running('budget-refresh-fallback');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const participant = { ...document, text: botText('en') };
		await runInDurableObject(stub, async instance => {
			const runtime = instance as unknown as InspectRuntime;
			const original = runtime.env;
			const { binding, calls } = recordD1Calls(original.BICKR_D1, async () => { throw new Error('temporary D1 failure'); });
			runtime.env = { ...original, BICKR_D1: binding };
			try {
				const refreshed = await runtime.withRunExecution(runId, runtime.activeAbortController!.signal, () => runtime.botWithCurrentRuntimeBudget(participant));
				expect(refreshed).toBe(participant);
				expect(calls).toHaveLength(1);
			} finally {
				runtime.env = original;
			}
		});
	});

	it('settles at its deadline, fences late publication, and does not release a successor', async () => {
		const { stub, bot, runId } = await running('liveness-deadline');
		await runInDurableObject(stub, (_, state) => {
			const journal = new RunLiveness(state.storage);
			const current = journal.read()!;
			if (current.kind !== 'active') throw new Error('Expected active');
			journal.write({ ...current, lastProgressAt: Date.now() - runInactivityMs - 1 });
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await runInDurableObject(stub, (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			expect(runtime.activeRunId).toBeNull();
			expect(() => runtime.withRunExecution(runId, new AbortController().signal, () => runtime.appendEvent(runId, 'tool_result', {}))).toThrow();
			expect(new RunLiveness(state.storage).read()).toBeNull();
			expect(state.storage.sql.exec<{ type: string }>('SELECT type FROM events WHERE run_id = ? AND type = ?', runId, 'tick_failed').toArray()).toHaveLength(1);
		});
		const index = await testEnv.BICKR_D1.prepare('SELECT status FROM bot_runtime_index WHERE bot_id = ?').bind(bot.id).first<{status: string}>();
		expect(index?.status).toBe('failed');
		await testEnv.BICKR_D1.prepare("UPDATE bot_runtime_index SET status = 'running', active_run_id = 'successor' WHERE bot_id = ?").bind(bot.id).run();
		await runDurableObjectAlarm(stub);
		expect(await testEnv.BICKR_D1.prepare('SELECT active_run_id FROM bot_runtime_index WHERE bot_id = ?').bind(bot.id).first()).toMatchObject({ active_run_id: 'successor' });
	});

	it('keeps terminal failure durable when release rejects, then alarm retries its CAS', async () => {
		const { stub, runId } = await running('liveness-release');
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			const original = runtime.env;
			runtime.env = { ...original, BICKR_D1: { prepare: () => { throw new Error('injected D1 outage'); } } as unknown as D1Database };
			try {
				expect(await runtime.finalizeRun(testResultContext, runId, 'tick_failed', { message: 'original run failure' })).toBe(true);
				expect(new RunLiveness(state.storage).read()?.kind).toBe('finalizing');
				expect(state.storage.sql.exec<{payload_json: string}>('SELECT payload_json FROM events WHERE type = ?', 'tick_failed').one().payload_json).toContain('runtime_release');
			} finally { runtime.env = original; }
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await runInDurableObject(stub, (_, state) => expect(new RunLiveness(state.storage).read()).toBeNull());
	});

	it.each([
		{ failure: 'D1 overload', status: 'completed', cause: 'service_busy' },
		{ failure: 'unexpected error', status: 'completed', cause: 'runtime_error' },
		{ failure: 'Stop', status: 'stopped', cause: undefined },
		{ failure: 'lost lease', status: 'stopped', cause: undefined },
	])('handles $failure while preparing the visit-end summary', async ({ failure, status, cause }) => {
		const { bot, stub, runId } = await running(`visit-end-${failure.toLowerCase().replaceAll(' ', '-')}`);
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const text = botText('en');
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime & {
				appendLoopMessage(context: typeof testResultContext, run: string, message: BotInferenceSubmissionMessage, origin: 'provider_response' | 'tool_result'): unknown;
				renewProgressLease(botId: string, run: string, signal: AbortSignal): Promise<void>;
			};
			const readHistory = () => state.storage.sql.exec(
				"SELECT * FROM loop_messages WHERE run_id = ? AND origin IN ('provider_response', 'tool_result') ORDER BY seq", runId,
			).toArray();
			let history: ReturnType<typeof readHistory> = [];
			const provider = vi.spyOn(runtime, 'runProviderLoop').mockImplementationOnce(async () => {
				runtime.appendLoopMessage(testResultContext, runId, {
					role: 'assistant', tool_calls: [{ id: 'read', type: 'function', function: { name: 'read_note', arguments: '{"id":"memory"}' } }],
				}, 'provider_response');
				runtime.appendLoopMessage(testResultContext, runId, attachToolResultView({ role: 'tool', tool_call_id: 'read', content: '' }, {
					...resultViewBase(text, document.createdAt), kind: 'read_note', id: 'memory', content: 'Private history.',
					links: [{ ref: { kind: 'participant', entityId: bot.id, handle: document.handle }, deleted: false }],
				}), 'tool_result');
				history = readHistory();
				return { toolCallCount: 1, spotlightMutationCount: 0, logOffCalled: false };
			});
			const signal = runtime.activeAbortController!.signal;
			const original = runtime.env;
			let contextRead = false;
			const { binding } = recordD1Calls(original.BICKR_D1, async ({ queries }) => {
				if (!queries[0]?.sql.startsWith("SELECT 'participant' AS kind, bot_id AS id, handle")) return;
				contextRead = true;
				if (failure === 'D1 overload') throw new Error(d1OverloadMessage);
				if (failure === 'unexpected error') throw new Error('Private history. Internal renderer failure.');
				if (failure === 'Stop') {
					await runtime.stopTick(bot.id);
					signal.throwIfAborted();
				}
				if (failure === 'lost lease') {
					await original.BICKR_D1.prepare('UPDATE bot_runtime_index SET active_run_id = ? WHERE bot_id = ? AND active_run_id = ?')
						.bind('replacement-run', bot.id, runId).run();
					await runtime.renewProgressLease(bot.id, runId, signal);
				}
			});
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(binding as unknown as D1Database, { sleep: async () => {} }) as unknown as D1DatabaseLike };
			try {
				expect(await runtime.runAdmittedTick(bot.id, 'manual', {}, {
					bot: { ...document, text },
					providerSettings: { text, apiKey: 'fixture', baseUrl: 'https://provider.test/v1', model: 'fixture', toolCalls: 'at_will', temperature: 0.2 },
					runId, abortController: runtime.activeAbortController!, mode: 'normal', setupMode: 'continuation',
				})).toMatchObject({ status });
				expect(contextRead).toBe(true);
				expect(history).toHaveLength(2);
				expect(readHistory()).toEqual(history);
				expect(state.storage.sql.exec('SELECT id FROM compaction_sessions').toArray()).toEqual([]);
				expect(warn.mock.calls.filter(([label]) => label === 'visit-end compaction failed')).toEqual(cause
					? [['visit-end compaction failed', { runId, cause: { kind: cause } }]] : []);
			} finally {
				runtime.env = original;
				warn.mockRestore();
				provider.mockRestore();
			}
		});
	});

	it('completes the visit after a rejected summary and keeps a thought pending', async () => {
		const { bot, stub, runId } = await running('last-large-result');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const text = botText('en');
		const participant = { ...document, text, tickSettings: { ...document.tickSettings, contextWindowTokens: 40_000 } };
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime & {
				appendLoopMessage(context: typeof testResultContext, run: string, message: BotInferenceSubmissionMessage, origin: 'provider_response' | 'tool_result'): { seq: number };
				fetchProviderCompactionResponse(): Promise<unknown>;
				injectThought(text: string): { kind: string };
			};
			const provider = vi.spyOn(runtime, 'runProviderLoop').mockImplementationOnce(async () => {
				runtime.appendLoopMessage(testResultContext, runId, {
					role: 'assistant', tool_calls: [{ id: 'last', type: 'function', function: { name: 'read_note', arguments: '{"id":"last"}' } }],
				}, 'provider_response');
				runtime.appendLoopMessage(testResultContext, runId, attachToolResultView({ role: 'tool', tool_call_id: 'last', content: '' },
					{ ...resultViewBase(text, document.createdAt), kind: 'read_note', id: 'last', content: 'Large last result. '.repeat(14_000), links: [] }), 'tool_result');
				return { toolCallCount: 1, spotlightMutationCount: 0, logOffCalled: false };
			});
			const summarize = vi.spyOn(runtime, 'fetchProviderCompactionResponse').mockImplementation(async () => {
				expect(runtime.injectThought('An owner thought for the next visit').kind).toBe('created');
				throw new ProviderRequestError(402, 'fixture', 'https://provider.test/v1', 'Insufficient credits');
			});
			try {
				expect(await runtime.runAdmittedTick(bot.id, 'manual', {}, {
					bot: participant,
					providerSettings: { text, apiKey: 'fixture', baseUrl: 'https://provider.test/v1', model: 'fixture', toolCalls: 'at_will', temperature: 0.2 },
					runId, abortController: runtime.activeAbortController!, mode: 'normal', setupMode: 'continuation',
				})).toMatchObject({ status: 'completed' });
				expect(summarize).toHaveBeenCalledTimes(1);
				expect(await runtime.readStatus(bot.id)).toMatchObject({ enabled: true });
				expect(state.storage.sql.exec("SELECT seq FROM events WHERE run_id = ? AND type = 'tick_failed'", runId).toArray()).toHaveLength(0);
				expect(state.storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE run_id = ? AND type = 'compaction' ORDER BY seq DESC LIMIT 1", runId).one().payload_json).toContain('"status":"failed"');
				expect(state.storage.sql.exec<{ outcome_json: string }>('SELECT outcome_json FROM compaction_sessions').one().outcome_json).toContain('"kind":"failed"');
				expect(state.storage.sql.exec<{ text: string }>('SELECT text FROM injections WHERE consumed_at IS NULL').toArray()).toContainEqual({ text: 'An owner thought for the next visit' });
				expect(state.storage.sql.exec("SELECT seq FROM loop_messages WHERE run_id = ? AND origin = 'tool_result' AND compacted_by IS NULL", runId).toArray()).toHaveLength(1);
				expect(state.storage.sql.exec("SELECT seq FROM events WHERE run_id = ? AND type = 'tick_completed'", runId).toArray()).toHaveLength(1);
			} finally {
				summarize.mockRestore();
				provider.mockRestore();
			}
		});
		const notice = await testEnv.BICKR_D1.prepare('SELECT body FROM human_notifications WHERE event_key = ?')
			.bind(`bot_runtime_failed:${bot.id}:${runId}`).first();
		expect(notice).toBeNull();
	});

	it('settles visit-end compaction when the lease check fails after a valid answer', async () => {
		const { bot, stub, runId } = await running('last-summary-renewal');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const text = botText('en');
		const participant = { ...document, text, tickSettings: { ...document.tickSettings, contextWindowTokens: 40_000 } };
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime & {
				appendLoopMessage(context: typeof testResultContext, run: string, message: BotInferenceSubmissionMessage, origin: 'provider_response' | 'tool_result'): unknown;
				fetchProviderCompactionResponse(): Promise<unknown>;
				broadcastControl(message: { type: string; event?: BotRuntimeEvent }): void;
			};
			const historyRows = () => state.storage.sql.exec(
				"SELECT seq, message_json, compacted_by FROM loop_messages WHERE run_id = ? AND origin IN ('provider_response', 'tool_result', 'compaction') ORDER BY seq", runId,
			).toArray();
			let history: ReturnType<typeof historyRows> = [];
			const provider = vi.spyOn(runtime, 'runProviderLoop').mockImplementationOnce(async () => {
				runtime.appendLoopMessage(testResultContext, runId, {
					role: 'assistant', tool_calls: [{ id: 'last', type: 'function', function: { name: 'read_note', arguments: '{"id":"last"}' } }],
				}, 'provider_response');
				runtime.appendLoopMessage(testResultContext, runId, attachToolResultView({ role: 'tool', tool_call_id: 'last', content: '' },
					{ ...resultViewBase(text, document.createdAt), kind: 'read_note', id: 'last', content: 'Large last result. '.repeat(14_000), links: [] }), 'tool_result');
				history = historyRows();
				return { toolCallCount: 1, spotlightMutationCount: 0, logOffCalled: false };
			});
			const earlier = {
				complete: { status: 'complete', summary: 'Earlier summary.' },
				failed: { status: 'failed', error: 'Earlier specific failure.' },
			};
			runtime.appendEvent(runId, 'compaction', earlier.complete);
			runtime.appendEvent(runId, 'compaction', earlier.failed);
			const broadcast = vi.spyOn(runtime, 'broadcastControl');
			const summarize = vi.spyOn(runtime, 'fetchProviderCompactionResponse').mockResolvedValue({
				content: 'Summary of reading the last note.', responseId: 'note-summary', responseModel: 'fixture',
				usage: { promptTokens: 30_000, completionTokens: 900, totalTokens: 30_900, cachedTokens: 0, reasoningTokens: 100, cost: 0.2, raw: { total_tokens: 30_900, cost: 0.2 } },
			});
			const original = runtime.env;
			// Exhaust one logical check, then let the separate check before
			// finalization succeed.
			let refusals = 1 + d1OverloadReadRetry.retries;
			const { binding } = recordD1Calls(original.BICKR_D1, async ({ queries }) => {
				if (!refusals || !summarize.mock.calls.length || !queries[0]?.sql.includes('SELECT 1 AS owned FROM bot_runtime_index')) return;
				refusals -= 1;
				throw new Error(d1OverloadMessage);
			});
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(binding as unknown as D1Database, { sleep: async () => {} }) as unknown as D1DatabaseLike };
			try {
				expect(await runtime.runAdmittedTick(bot.id, 'manual', {}, {
					bot: participant,
					providerSettings: { text, apiKey: 'fixture', baseUrl: 'https://provider.test/v1', model: 'fixture', toolCalls: 'at_will', temperature: 0.2 },
					runId, abortController: runtime.activeAbortController!, mode: 'normal', setupMode: 'continuation',
				})).toEqual({ runId, status: 'completed' });
				expect(refusals).toBe(0);
				expect(summarize).toHaveBeenCalledOnce();
				expect(warn.mock.calls.filter(([label]) => label === 'visit-end compaction failed')).toEqual([
					['visit-end compaction failed', { runId, cause: { kind: 'service_busy' } }],
				]);
				const events = state.storage.sql.exec<{ seq: number; payload_json: string }>(
					"SELECT seq, payload_json FROM events WHERE run_id = ? AND type = 'compaction' ORDER BY seq", runId,
				).toArray();
				const failed = { status: 'failed', error: 'Loop context compaction failed.' };
				expect(events.map(event => JSON.parse(event.payload_json))).toEqual([earlier.complete, earlier.failed, expect.objectContaining(failed)]);
				const seq = events[2]!.seq;
				expect(broadcast.mock.calls.flatMap(([message]) => message.event?.seq === seq ? [message.event.payload] : [])).toEqual([
					expect.objectContaining({ status: 'pending' }), expect.objectContaining(failed),
				]);
				expect(state.storage.sql.exec(
					"SELECT json_extract(outcome_json, '$.kind') AS outcome FROM compaction_sessions WHERE run_id = ?", runId,
				).toArray()).toEqual([{ outcome: 'failed' }]);
				expect(state.storage.sql.exec(
					"SELECT r.state, json_extract(a.outcome_json, '$.kind') AS outcome, u.total_tokens, u.cost FROM inference_requests r JOIN inference_attempts a ON a.request_id = r.id JOIN provider_usage u ON u.id = a.usage_id WHERE r.run_id = ?", runId,
				).toArray()).toEqual([{ state: 'succeeded', outcome: 'success', total_tokens: 30_900, cost: 0.2 }]);
				expect(state.storage.sql.exec('SELECT id FROM provider_usage WHERE run_id = ?', runId).toArray()).toHaveLength(1);
				expect(history).toHaveLength(2);
				expect(historyRows()).toEqual(history);
			} finally {
				runtime.env = original;
				warn.mockRestore();
				summarize.mockRestore();
				provider.mockRestore();
				broadcast.mockRestore();
			}
		});
	});

	it.each([
		{ handle: 'compaction-output-notice', kind: 'compaction_output', outcome: 'none' },
		{ handle: 'compaction-reduction-notice', kind: 'reduction', outcome: 'confirmed' },
		{ handle: 'compaction-reduction-edited', kind: 'reduction', outcome: 'superseded' },
		{ handle: 'reply-output-notice', kind: 'output', outcome: 'confirmed' },
		{ handle: 'reply-output-edited', kind: 'output', outcome: 'superseded' },
	])('reports the failure and pause request for $handle in status, the log and the notice', async ({ handle, kind, outcome }) => {
		const pause = outcome !== 'none';
		const { bot, stub, runId } = await running(handle);
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const text = botText('en');
		const unfinished = 'Unfinished private response.';
		const error = kind === 'reduction'
			? new PersistentCompactionReductionFailureError(4, '{}', {
				decision: { kind: 'baseline', selection: { kind: 'model_default' } },
				selection: { kind: 'model_default' },
				provenance: {
					configuration: null, modelDefault: { kind: 'absent' }, safetyFloor: { kind: 'model_default' },
					learnedFloor: null, baselineSelection: { kind: 'model_default' }, support: 'unknown', policySource: 'custom_provider',
				},
			}, unfinished)
			: kind === 'output' ? new ProviderOutputLimitError(5_000, 'length', 'max_output_tokens')
				: new ProviderCompactionOutputLimitError(unfinished, 'length', 'max_output_tokens');
		const requested = 'Bickr requested a pause. Check the participant’s status.';
		const message = kind === 'reduction'
			? `Context compaction isolated repair failed to produce a shorter summary after 4 attempts. ${requested}`
			: kind === 'output'
				? `The model reached the limit of 5000 generated tokens per request before it finished its reply (length/max_output_tokens). ${requested} Raise "Max generated tokens per request", or lower the reasoning effort. If paused, resume it after changing the settings.`
				: ownerFacingCompactionOutputLimitMessage('length', 'max_output_tokens');
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			const originalEnv = runtime.env;
			const queue = new ExclusiveOperationQueue();
			if (pause) runtime.env = {
				...originalEnv,
				USER_BOTS: {
					idFromName: (name: string) => name,
					get: (ownerUserId: string) => ({
						fetch: (request: Request) => outcome === 'superseded' ? Promise.resolve(new Response(null, { status: 412 })) : handleAgentRuntimeRequest(
							request, originalEnv as Parameters<typeof handleAgentRuntimeRequest>[1],
							{ ownerUserId, objectId: 'test-owner', queue },
						),
					}),
				},
			};
			const provider = vi.spyOn(runtime, 'runProviderLoop').mockRejectedValueOnce(error);
			try {
				expect(await runtime.runAdmittedTick(bot.id, 'manual', {}, {
					bot: { ...document, text },
					providerSettings: { text, apiKey: 'fixture', baseUrl: 'https://provider.test/v1', model: 'fixture', toolCalls: 'at_will', temperature: 0.2 },
					runId, abortController: runtime.activeAbortController!, mode: 'normal', setupMode: 'continuation',
				})).toMatchObject({ status: 'failed', error: message });
			} finally {
				provider.mockRestore();
				runtime.env = originalEnv;
			}
			expect(await runtime.readStatus(bot.id)).toMatchObject({ enabled: outcome !== 'confirmed', status: 'failed', lastError: message });
			const { payload_json } = state.storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'tick_failed' AND run_id = ?", runId).one();
			expect(JSON.parse(payload_json)).toMatchObject({ message, cause: { kind: error.kind }, ...(pause ? { pauseRequested: true } : {}) });
			expect(payload_json).not.toContain(unfinished);
			if (kind === 'reduction') {
				const row = state.storage.sql.exec<{ message_json: string }>("SELECT message_json FROM loop_messages WHERE origin = 'runtime_error' AND run_id = ?", runId).one();
				expect(JSON.parse(row.message_json).content).toBe('Context compaction did not produce a shorter summary after 4 attempts.');
			}
		});
		const notice = await testEnv.BICKR_D1.prepare('SELECT body FROM human_notifications WHERE event_key = ?')
			.bind(`bot_runtime_failed:${bot.id}:${runId}`).first<{ body: string }>();
		expect(notice?.body).toContain(message);
		expect(notice?.body).not.toContain(unfinished);
	});

	it('stops independently of the transition queue and preserves a single terminal outcome', async () => {
		const { stub, bot, runId } = await running('liveness-stop');
		await runInDurableObject(stub, async (instance, state) => {
			const runtime = instance as unknown as InspectRuntime;
			runtime.setPendingTool(botText('en'), runId, { id: 'call-pending', type: 'function', function: { name: 'reply_to_comment', arguments: '{}' } }, {}, { role: 'assistant', reasoning: 'I should reply to the comment.' }, null, { id: 'request', eventSeq: 1 });
			runtime.markPendingToolDispatched(runId, 'call-pending');
			expect(await runtime.stopTick(bot.id)).toMatchObject({ kind: 'stopped' });
			const messages = state.storage.sql.exec<{ role: string; message_json: string }>('SELECT * FROM loop_messages ORDER BY seq').toArray();
			expect(messages.map((message) => message.role)).toEqual(['assistant', 'tool']);
			expect(renderStoredLoopMessage(messages[1]!, testResultContext).content).toBe(unknownToolOutcomeMessage(botText('en'), 'reply_to_comment'));
			expect(messages[0]?.message_json).toContain('I should reply to the comment.');
			expect(runtime.activeRunId).toBeNull();
			expect(() => runtime.withRunExecution(runId, new AbortController().signal, () => runtime.appendEvent(runId, 'assistant_message', {}))).toThrow();
			expect(state.storage.sql.exec('SELECT seq FROM events WHERE type = ?', 'tick_stopped').toArray()).toHaveLength(1);
		});
	});
});

describe('admission cancellation fence in real D1', () => {
	it('permanently refuses a delayed claim after Stop, even after a successor releases', async () => {
		const { bot, runId, stub } = await running('claim-fence');
		// The local journal exists, but the pending claim has not reached D1.
		await testEnv.BICKR_D1.prepare("UPDATE bot_runtime_index SET status = 'idle', active_run_id = NULL, admission_token = NULL WHERE bot_id = ?").bind(bot.id).run();
		await runInDurableObject(stub, async (instance) => {
			expect(await (instance as unknown as InspectRuntime).stopTick(bot.id)).toMatchObject({ kind: 'stopped' });
		});
		const { claimRuntimeRun, releaseRuntimeRun } = await import('../workers/agent-runtime/src/runtime/bot-runtime');
		const now = new Date().toISOString();
		const lease = new Date(Date.now() + runInactivityMs).toISOString();
		expect(await claimRuntimeRun(testEnv.BICKR_D1, bot.id, runId, lease, now, 'spotlight', null)).toBe('refused');
		expect(await claimRuntimeRun(testEnv.BICKR_D1, bot.id, 'successor-fence', lease, now, 'spotlight', runId)).toBe('claimed');
		expect(await releaseRuntimeRun(testEnv.BICKR_D1, { botId: bot.id, runId: 'successor-fence', status: 'idle', nextDueAt: null, lastError: null, now })).toBe(true);
		expect(await claimRuntimeRun(testEnv.BICKR_D1, bot.id, runId, lease, now, 'spotlight', null)).toBe('refused');
	});
});


it('finalizes a rejected admission claim immediately with the original cause', async () => {
	const { stub, bot } = await running('claim-rejection');
	await runInDurableObject(stub, async (instance, state) => {
		const runtime = instance as unknown as InspectRuntime;
		await runtime.stopTick(bot.id);
		const original = runtime.env;
		const settings = runtime.effectiveProviderSettings;
		runtime.effectiveProviderSettings = async () => ({ settings: {} });
		runtime.env = { ...original, BICKR_D1: new Proxy(original.BICKR_D1, {
			get(target, property) {
				if (property === 'prepare') return (sql: string) => {
					if (sql.includes("SET status = 'running'")) throw new Error('Injected admission failure');
					return target.prepare(sql);
				};
				return Reflect.get(target, property, target);
			},
		}) };
		try {
			expect(await runtime.admitTick(bot.id, 'manual', {})).toMatchObject({ admitted: false, result: { kind: 'run', run: { status: 'failed' } } });
			expect(new RunLiveness(state.storage).read()).toBeNull();
			const failure = state.storage.sql.exec<{ value_json: string }>(
				"SELECT value_json FROM runtime_state WHERE key = 'run_failure_streak_v1'",
			).one();
			expect(JSON.parse(failure.value_json)).toMatchObject({ failures: 1 });
			const event = state.storage.sql.exec<{ payload_json: string }>("SELECT payload_json FROM events WHERE type = 'tick_failed'").one();
			expect(event.payload_json).toContain('Injected admission failure');
			expect(event.payload_json).toContain('admission_failure');
		} finally {
			runtime.env = original;
			runtime.effectiveProviderSettings = settings;
		}
	});
});
