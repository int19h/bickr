import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JsonObject } from '@bickr/shared/model';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { AgentLogStore, agentLogFailure } from './agent-log-store';
import { ownerFacingRuntimeErrorMessage, botFacingRuntimeErrorMessage } from '@bickr/shared/runtime-errors';
import { RunLiveness, runInactivityMs, untilRunStopped } from './run-liveness';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { testResultContext } from './result-render-context.test-support';
import { botText } from '../localization';
import { providerRequestTimeoutMs, providerStreamIdleTimeoutMs, providerStreamOutputTimeoutMs } from '../constants';
import { providerCompactionSummaryProperty, toolDefinitionsForProviderRound } from '../prompt-and-tools';
import { ProviderRoutingRetry } from '../provider/retry';
import { runtimeErrorCause } from '../errors';
import { routingConfigurationFailure } from './routing-failure';
import ignoredSingle from '../../../../test/fixtures/openrouter-routing/ignored-single.json';
import ignoredMultiple from '../../../../test/fixtures/openrouter-routing/ignored-multiple.json';
import toolCompatibility from '../../../../test/fixtures/openrouter-routing/tool-compatibility.json';

const text = botText('en');
const settings = {
	text,
	baseUrl: 'https://openrouter.ai/api/v1',
	model: 'deepseek/deepseek-v4.1-flash',
	temperature: 0.2,
	providerRouting: { only: ['baidu/fp8'] },
};
const owner = settings.providerRouting;
const messages = [{ role: 'user', content: 'Retain the important parts.' }];
const limits = { minLength: 1, maxLength: 4_000, maxCompletionTokens: 1_000 };

function streamReply(...chunks: object[]): Response {
	return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n');
}

function rateLimit(generationTime: number, provider = 'Baidu', stream = false): Response {
	const payload = {
		error: {
			code: 429,
			message: 'Provider returned error',
			metadata: { provider_name: provider, provider_error_code: 'tpm_rate_limit_exceeded', generation_time: generationTime },
		},
	};
	return stream ? streamReply(payload) : Response.json(payload, { status: 429 });
}

function loopSuccess(): Response {
	return streamReply({ choices: [{ delta: { content: 'Recovered.' } }] });
}

function heartbeatStream(schedule: Array<[number, object | '[DONE]']> = [], onCancel?: () => void): Response {
	const encoder = new TextEncoder();
	let heartbeats: ReturnType<typeof setInterval>;
	const sends: Array<ReturnType<typeof setTimeout>> = [];
	return new Response(new ReadableStream<Uint8Array>({
		start(stream) {
			heartbeats = setInterval(() => stream.enqueue(encoder.encode(': heartbeat\n\n')), 15_000);
			for (const [at, payload] of schedule) {
				sends.push(setTimeout(() => {
					const data = payload === '[DONE]' ? payload : JSON.stringify(payload);
					stream.enqueue(encoder.encode(`data: ${data}\n\n`));
					if (payload === '[DONE]') {
						clearInterval(heartbeats);
						stream.close();
					}
				}, at));
			}
		},
		cancel() {
			clearInterval(heartbeats);
			for (const send of sends) clearTimeout(send);
			onCancel?.();
		},
	}));
}

function compactReply(valid: boolean): object {
	return { choices: [{ message: { content: valid ? JSON.stringify({ [providerCompactionSummaryProperty]: 'Recovered.' }) : '{}' } }] };
}

async function harness(send: (attempt: number) => Response | Promise<Response>) {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	vi.spyOn(Math, 'random').mockReturnValue(0.5);
	const sqlite = createRuntimeTestStorage();
	sqlite.database.exec(runtimeSchema);
	const dispatches: Array<{ at: number; provider?: JsonObject }> = [];
	let signalDispatch!: () => void;
	const firstDispatch = new Promise<void>(resolve => { signalDispatch = resolve; });
	const controller = new AbortController();
	const alarmErrors: unknown[] = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const storage = {
		...sqlite,
		async setAlarm(at: number) {
			clearTimeout(timer);
			timer = setTimeout(() => { void runtime.alarm().catch((error: unknown) => alarmErrors.push(error)); }, Math.max(at - Date.now(), 0));
		},
		async deleteAlarm() { clearTimeout(timer); },
	};
	const liveness = new RunLiveness(storage);
	const release = { bind: () => release, run: async () => ({ success: true, meta: { changes: 1 } }) };
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		state: { storage, getWebSockets: () => [] },
		env: { BICKR_D1: { prepare: () => release } },
		liveness,
		activeRunId: 'run',
		activeAbortController: controller,
		resultRenderContextForRows: async () => testResultContext,
		renewProgressLease: vi.fn(async () => {}),
	});
	vi.stubGlobal('fetch', vi.fn(async (_input, init: RequestInit) => {
		const request = JSON.parse(String(init.body));
		dispatches.push({ at: Date.now(), provider: request.provider });
		signalDispatch();
		return send(dispatches.length);
	}));
	await liveness.begin({
		botId: 'bot', runId: 'run', trigger: 'manual', intervalMs: 86_400_000, claimToken: null,
		failureIdentity: { participantRevision: 1 },
	});
	runtime.appendEvent('run', 'provider_request', {});
	const run = (operation: () => Promise<unknown>) =>
		runtime.withRunExecution('run', controller.signal, () => untilRunStopped(controller.signal, operation)).catch((error: unknown) => error);
	return {
		run,
		runtime,
		liveness,
		dispatches,
		firstDispatch,
		controller,
		alarmErrors,
		loop: (routing?: JsonObject, retry?: ProviderRoutingRetry) => run(() =>
			runtime.callProvider({ ...settings, providerRouting: routing }, messages, [], 'run', 1, controller.signal, 'bot',
				undefined, undefined, undefined, 'test-session', undefined, undefined, retry)),
		compact: () => run(() => runtime.callProviderForCompaction(
			settings, messages, 'run', controller.signal, limits, undefined, 'structured_output', 1,
		)),
		events: (type: string) => sqlite.sql.exec<{ payload_json: string }>(
			'SELECT payload_json FROM events WHERE type = ? ORDER BY seq', type,
		).toArray().map(row => JSON.parse(row.payload_json)),
		close() { clearTimeout(timer); sqlite.database.close(); },
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it('keeps the diagnostic without a rejected answer after a bodyless 204', async () => {
	const h = await harness(attempt => attempt === 1 ? new Response(null, { status: 204 }) : loopSuccess());
	try {
		const result = h.loop(owner);
		await vi.advanceTimersByTimeAsync(3_000);
		expect(await result).toMatchObject({ content: 'Recovered.' });
		const log = new AgentLogStore(h.runtime.state.storage);
		expect(log.request(log.byEvent('run', 1)!.id).attempts[0]?.outcome).toEqual({
			kind: 'provider_error', status: 502, errorType: null,
			message: 'Inference request failed with status 502. Response: Inference provider did not return a streaming response body.',
		});
	} finally { h.close(); }
});

describe('routing across provider attempts', () => {
	it.each([false, true])('restores the owner routing after an ignored-step 404 (streamed 429: %s)', async (stream) => {
		const h = await harness(attempt => [
			() => rateLimit(191, 'Baidu', stream),
			() => Response.json(ignoredSingle, { status: 404 }),
			() => rateLimit(361, 'Baidu', stream),
			loopSuccess,
		][attempt - 1]!());
		try {
			const result = h.loop(owner);
			await vi.advanceTimersByTimeAsync(36_000);
			expect(await result).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches).toEqual([
				{ at: 0, provider: owner },
				{ at: 0, provider: { ...owner, ignore: ['Baidu'] } },
				{ at: 9_000, provider: owner },
				{ at: 36_000, provider: owner },
			]);
			expect(h.events('provider_retry').map(event => [event.attempt, event.delayMs])).toEqual([[2, 0], [3, 9_000], [4, 27_000]]);
		} finally { h.close(); }
	});

	it('keeps added routing and its 429 key through schema repair, then keeps the restore lock on another repair', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(compactReply(false)),
			() => Response.json(ignoredSingle, { status: 404 }),
			() => rateLimit(361),
			() => Response.json(compactReply(false)),
			() => rateLimit(401),
			() => Response.json(compactReply(true)),
		][attempt - 1]!());
		try {
			const result = h.compact();
			await h.firstDispatch;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(await result).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches).toEqual([
				{ at: 0, provider: owner },
				{ at: 0, provider: { ...owner, ignore: ['Baidu'] } },
				{ at: 0, provider: { ...owner, ignore: ['Baidu'] } },
				{ at: 3_000, provider: owner },
				{ at: 12_000, provider: owner },
				{ at: 12_000, provider: owner },
				{ at: 15_000, provider: owner },
			]);
		} finally { h.close(); }
	});

	it('unwraps a compaction routing failure and starts each outer compaction with owner routing', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(compactReply(true)),
			() => Response.json(ignoredSingle, { status: 404 }),
		][attempt - 1]!());
		try {
			expect(await h.compact()).toMatchObject({ content: 'Recovered.' });
			const cause = runtimeErrorCause(await h.compact());
			expect(cause).toMatchObject({ kind: 'provider_compaction_request' });
			expect(routingConfigurationFailure(cause)).toMatchObject({
				key: { requestedModel: settings.model, step: 'ignored_providers', only: owner.only, ignore: [] },
				retry: { kind: 'owner' },
			});
			expect(h.dispatches.map(attempt => attempt.provider)).toEqual([owner, { ...owner, ignore: ['Baidu'] }, owner]);
		} finally { h.close(); }
	});

	it('preserves owner ignores and restores the key from the most recently added ignore', async () => {
		const routing = { only: ['baidu/fp8', 'another'], ignore: ['Owner Pin'] };
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => rateLimit(231, 'Another'),
			() => Response.json(ignoredMultiple, { status: 404 }),
			() => rateLimit(361, 'Another'),
			loopSuccess,
		][attempt - 1]!());
		try {
			const result = h.loop(routing);
			await vi.advanceTimersByTimeAsync(108_000);
			expect(await result).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches.map(attempt => attempt.provider)).toEqual([
				routing, { ...routing, ignore: ['Owner Pin', 'Baidu'] },
				{ ...routing, ignore: ['Owner Pin', 'Baidu', 'Another'] }, routing, routing,
			]);
		} finally { h.close(); }
	});

	it('leaves the routing field absent after restore and stops on a different retryable error', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(ignoredSingle, { status: 404 }),
			() => new Response('Different failure', { status: 503 }),
		][attempt - 1]!());
		try {
			const result = h.loop();
			await vi.advanceTimersByTimeAsync(100_000);
			expect(runtimeErrorCause(await result)).toMatchObject({ kind: 'provider_loop_request', attempts: 3, cause: { status: 503 } });
			expect(h.dispatches.map(attempt => attempt.provider)).toEqual([undefined, { ignore: ['Baidu'] }, undefined]);
		} finally { h.close(); }
	});

	it('does not exceed five attempts when another 429 follows each restored request', async () => {
		const h = await harness(attempt => attempt === 2 ? Response.json(ignoredSingle, { status: 404 }) : rateLimit(attempt));
		try {
			const result = h.loop(owner);
			await vi.advanceTimersByTimeAsync(117_000);
			expect(runtimeErrorCause(await result)).toMatchObject({ kind: 'provider_loop_request', attempts: 5, cause: { status: 429 } });
			expect(h.dispatches.map(attempt => attempt.at)).toEqual([0, 0, 9_000, 36_000, 117_000]);
		} finally { h.close(); }
	});

	it('keeps the ignored-step 404 and all retry provenance when it arrives on attempt five', async () => {
		const h = await harness(attempt => attempt === 5 ? Response.json(ignoredMultiple, { status: 404 }) : rateLimit(attempt, `Provider ${attempt}`));
		try {
			expect(runtimeErrorCause(await h.loop(owner))).toMatchObject({
				kind: 'provider_loop_request', attempts: 5, cause: {
					status: 404,
					providerError: { routingStep: { kind: 'ignored_providers' } },
					routingAttempt: { retry: { kind: 'retry_added', addedProviders: ['Provider 1', 'Provider 2', 'Provider 3', 'Provider 4'] } },
				},
			});
			expect(h.dispatches).toHaveLength(5);
			expect(h.events('provider_retry')).toHaveLength(4);
		} finally { h.close(); }
	});

	it('restores owner routing and retries a tool-compatibility failure with attempts left', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(toolCompatibility, { status: 404 }),
			loopSuccess,
		][attempt - 1]!());
		try {
			const result = h.loop(owner);
			await vi.advanceTimersByTimeAsync(9_000);
			expect(await result).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches).toEqual([
				{ at: 0, provider: owner },
				{ at: 0, provider: { ...owner, ignore: ['Baidu'] } },
				{ at: 9_000, provider: owner },
			]);
		} finally { h.close(); }
	});

	it('restores owner routing for a compaction tool-compatibility failure', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(toolCompatibility, { status: 404 }),
			() => Response.json(compactReply(true)),
		][attempt - 1]!());
		try {
			const result = h.compact();
			await h.firstDispatch;
			await vi.advanceTimersByTimeAsync(9_000);
			expect(await result).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches.map(attempt => attempt.provider)).toEqual([owner, { ...owner, ignore: ['Baidu'] }, owner]);
		} finally { h.close(); }
	});

	it('uses temporary owner, participant, and agent-log text when the last attempt has a retry-added tool exclusion', async () => {
		const h = await harness(attempt => attempt === 5 ? Response.json(toolCompatibility, { status: 404 }) : rateLimit(attempt, `Provider ${attempt}`));
		const ownerMessage = `No remaining provider of ${settings.model} supports tools, because Bickr excluded a provider for a short time after an error. The next visit tries all configured providers again.`;
		const participantMessage = `The Bickr app reported a temporary provider problem for ${settings.model}. A later visit can succeed.`;
		try {
			const error = await h.loop(owner);
			const cause = runtimeErrorCause(error);
			expect(cause).toMatchObject({
				kind: 'provider_loop_request', attempts: 5,
				cause: { providerError: { routingStep: { kind: 'tool_compatibility' } }, routingAttempt: { retry: { kind: 'retry_added' } } },
			});
			expect(routingConfigurationFailure(cause)).toBeUndefined();
			expect(ownerFacingRuntimeErrorMessage(cause)).toBe(`Inference failed after 5 provider attempts: ${ownerMessage}`);
			expect(botFacingRuntimeErrorMessage(cause)).toBe(`Inference failed after 5 provider attempts. Last error: ${participantMessage}`);
			expect(agentLogFailure(error)).toMatchObject({ kind: 'provider_error', status: 404, message: ownerMessage });
			expect(h.dispatches).toHaveLength(5);
		} finally { h.close(); }
	});

	it('keeps the restore lock and starts a separate retry budget on malformed-output replay', async () => {
		const h = await harness(attempt => [
			() => rateLimit(191),
			() => Response.json(ignoredSingle, { status: 404 }),
			() => streamReply({ choices: [{ delta: { tool_calls: [
				{ index: 0, id: 'malformed', type: 'function', function: { name: 'log_off', arguments: '{"reason":' } },
			] } }] }),
			() => rateLimit(361),
			() => new Response('Invalid request', { status: 400 }),
		][attempt - 1]!());
		const bot = { id: 'bot', text, toolSettings: {}, tickSettings: { maxToolCallsPerTick: 1 } };
		Object.assign(h.runtime, {
			recordInferenceAttribution: () => undefined,
			ensureProviderPromptWithinBudget: async () => ({
				renderContext: testResultContext, allowedPromptTokens: 13_500, promptTokens: 100, requestMessages: messages,
				providerTools: toolDefinitionsForProviderRound(text),
			}),
		});
		try {
			const result = h.run(() => h.runtime.runProviderLoop(bot, settings, 'run', [], { mode: 'normal', signal: h.controller.signal }));
			await vi.advanceTimersByTimeAsync(12_000);
			expect(runtimeErrorCause(await result)).toMatchObject({ kind: 'provider_loop_request', attempts: 2, cause: { status: 400 } });
			expect(h.dispatches).toEqual([
				{ at: 0, provider: owner },
				{ at: 0, provider: { ...owner, ignore: ['Baidu'] } },
				{ at: 9_000, provider: owner },
				{ at: 9_000, provider: owner },
				{ at: 12_000, provider: owner },
			]);
			expect(h.events('provider_tool_call_dropped')).toEqual([expect.objectContaining({ retrying: true })]);
			expect(h.runtime.state.storage.sql.exec("SELECT id FROM inference_requests WHERE purpose = 'loop'").toArray()).toHaveLength(1);
			const log = new AgentLogStore(h.runtime.state.storage);
			const request = log.request(h.runtime.state.storage.sql.exec("SELECT id FROM inference_requests WHERE purpose = 'loop'").one().id);
			expect(request.attempts[2]?.outcome).toMatchObject({
				kind: 'dropped_invalid_output', rejectedResponse: { kind: 'stream', text: expect.stringContaining('malformed'), truncated: false },
			});
			expect(request.attempts[4]?.outcome).toMatchObject({
				kind: 'provider_error', rejectedResponse: { kind: 'excerpt', text: 'Invalid request', truncated: true },
			});
		} finally { h.close(); }
	});

	it('reconstructs the reply cut off by the output limit from explicit fields', async () => {
		const h = await harness(() => loopSuccess());
		const bot = { id: 'bot', text, toolSettings: {}, tickSettings: { maxToolCallsPerTick: 1 } };
		Object.assign(h.runtime, {
			recordInferenceAttribution: () => undefined,
			ensureProviderPromptWithinBudget: async () => ({
				renderContext: testResultContext, allowedPromptTokens: 13_500, promptTokens: 100,
				requestMessages: messages, providerTools: toolDefinitionsForProviderRound(text),
			}),
			consumeProviderResponse: async () => ({
				content: 'Rejected words', reasoning: '', reasoningDetails: [{ ownerData: 'other-owner' }],
				toolCalls: [{ id: 'original', type: 'function', function: { name: 'read_note', arguments: '{"id":', headers: 'secret-header' } }],
				rawResponse: 'secret-raw-metadata', apiKey: 'credential-secret', finish: { kind: 'output_limit', finishReason: 'length' },
			}),
		});
		try {
			const result = await h.run(() => h.runtime.runProviderLoop(bot, settings, 'run', [], { mode: 'normal', signal: h.controller.signal }));
			expect(runtimeErrorCause(result)).toMatchObject({ kind: 'provider_output_limit' });
			const log = new AgentLogStore(h.runtime.state.storage);
			const request = log.request(h.runtime.state.storage.sql.exec("SELECT id FROM inference_requests WHERE purpose = 'loop'").one().id);
			const outcome = request.attempts[0]?.outcome;
			expect(outcome).toMatchObject({ kind: 'validation', rejectedResponse: { kind: 'stream', truncated: true, text: expect.stringContaining('Rejected words') } });
			expect(JSON.stringify(outcome)).not.toMatch(/other-owner|secret-header|secret-raw-metadata|credential-secret/);
		} finally { h.close(); }
	});

	it('still retries immediately against a second allowed provider', async () => {
		const h = await harness(attempt => attempt === 1 ? rateLimit(191) : loopSuccess());
		const routing = { only: ['baidu/fp8', 'another'] };
		try {
			expect(await h.loop(routing)).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches).toEqual([{ at: 0, provider: routing }, { at: 0, provider: { ...routing, ignore: ['Baidu'] } }]);
			const log = new AgentLogStore(h.runtime.state.storage);
			const attempts = log.request(log.byEvent('run', 1)!.id).attempts;
			expect(attempts[0]?.outcome).toMatchObject({ rejectedResponse: { kind: 'excerpt', truncated: true, text: expect.stringContaining('Provider returned error') } });
			expect(attempts[1]?.outcome).toBeNull();
		} finally { h.close(); }
	});
});

describe('watchdog with live dispatch progress', () => {
	it('survives four header timeouts before the fifth loop dispatch', async () => {
		const h = await harness(attempt => attempt < 5 ? new Promise(() => {}) : loopSuccess());
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(4 * providerRequestTimeoutMs + 120_000);
			expect(await pending).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches.map(attempt => attempt.at)).toEqual([0, 63_000, 132_000, 219_000, 360_000]);
			const log = new AgentLogStore(h.runtime.state.storage);
			expect(log.request(log.byEvent('run', 1)!.id).attempts.slice(0, 4).map(attempt => attempt.outcome))
				.toEqual(Array.from({ length: 4 }, () => ({ kind: 'timeout' })));
			expect(h.runtime.activeRunId).toBe('run');
			expect(h.events('provider_request')).toHaveLength(1);
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('survives three slow schema repairs with one logical request', async () => {
		const h = await harness(async attempt => {
			await new Promise(resolve => setTimeout(resolve, 50_000));
			return new Response(new ReadableStream({
				start(stream) {
					setTimeout(() => {
						stream.enqueue(new TextEncoder().encode(JSON.stringify(attempt === 4 ? compactReply(true) : { choices: [{ message: { content: 'Rejected repair marker' } }] })));
						stream.close();
					}, 50_000);
				},
			}));
		});
		try {
			const pending = h.compact();
			await h.firstDispatch;
			await vi.advanceTimersByTimeAsync(400_000);
			expect(await pending).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches.map(attempt => attempt.at)).toEqual([0, 100_000, 200_000, 300_000]);
			const log = new AgentLogStore(h.runtime.state.storage);
			const attempts = log.request(log.byEvent('run', 1)!.id).attempts;
			expect(attempts[0]?.outcome).toMatchObject({ rejectedResponse: {
				kind: 'body', truncated: false, text: expect.stringContaining('Rejected repair marker'),
			} });
			expect(attempts[3]?.outcome).toMatchObject({ kind: 'success' });
			expect(h.events('provider_request')).toHaveLength(1);
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('does not extend the deadline when the retry stalls in lease renewal after its wait', async () => {
		const h = await harness(() => new Response('Overloaded', { status: 503 }));
		h.runtime.renewProgressLease.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise(() => {}));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(runInactivityMs - 1);
			expect(h.liveness.read()).toMatchObject({ kind: 'active', lastProgressAt: 0 });
			expect(h.events('provider_retry')).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(await pending).toMatchObject({ name: 'TickStoppedError' });
			expect(h.dispatches).toEqual([{ at: 0, provider: owner }]);
			expect(h.events('tick_failed')).toEqual([expect.objectContaining({ reason: 'run_inactivity' })]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('commits a watchdog failure before loading render context and fences a late dispatch', async () => {
		const h = await harness(loopSuccess);
		h.runtime.renewProgressLease.mockImplementationOnce(() =>
			new Promise(resolve => setTimeout(resolve, runInactivityMs + 1_000)));
		h.runtime.resultRenderContextForRows = () =>
			new Promise(resolve => setTimeout(() => resolve(testResultContext), 2_000));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(runInactivityMs);
			expect(h.liveness.read()).toMatchObject({
				kind: 'finalizing', terminalType: 'tick_failed',
				finishedAt: new Date(runInactivityMs).toISOString(),
				nextDueAt: new Date(2 * runInactivityMs).toISOString(),
			});
			expect(await pending).toMatchObject({ name: 'TickStoppedError' });
			expect(h.events('tick_failed')).toEqual([]);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(h.dispatches).toEqual([]);
			expect(h.events('tick_failed')).toEqual([expect.objectContaining({ reason: 'run_inactivity', inactivityMs: runInactivityMs })]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('extends the deadline for a dispatch just before expiry', async () => {
		let respond!: (response: Response) => void;
		const h = await harness(() => new Promise(resolve => { respond = resolve; }));
		h.runtime.renewProgressLease.mockImplementationOnce(() =>
			new Promise(resolve => setTimeout(resolve, runInactivityMs - 1)));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(runInactivityMs);
			expect(h.dispatches).toEqual([{ at: runInactivityMs - 1, provider: owner }]);
			expect(h.liveness.read()).toMatchObject({ kind: 'active', lastProgressAt: runInactivityMs - 1 });
			expect(h.events('tick_failed')).toEqual([]);
			respond(loopSuccess());
			expect(await pending).toMatchObject({ content: 'Recovered.' });
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('reports the attempt count after a 429 then silent headers', async () => {
		const h = await harness(attempt => attempt === 1 ? new Response('Busy', { status: 429 }) : new Promise<Response>(() => {}));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(3_000 + providerRequestTimeoutMs);
			expect(h.dispatches.map(d => d.at)).toEqual([0, 3_000]);
			expect(await pending).toMatchObject({
				kind: 'provider_loop_request', attempts: 2,
				originalError: { kind: 'provider_request_timeout', timeoutMs: providerRequestTimeoutMs },
			});
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('retries after 60 seconds without bytes on a connected stream', async () => {
		const cancel = vi.fn();
		const h = await harness(attempt => attempt === 1 ? new Response(new ReadableStream({ cancel })) : loopSuccess());
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(providerStreamIdleTimeoutMs - 1);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(cancel).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(3_000);
			expect(await pending).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches.map(d => d.at)).toEqual([0, 63_000]);
		} finally { h.close(); }
	});

	it.each([
		{ named: false, firstTokenAt: 65_000, dispatchAt: 3_000 },
		{ named: true, firstTokenAt: 122_000, dispatchAt: 0 },
	])('accepts first output at $firstTokenAt ms after a 429 (named provider: $named)', async ({ named, firstTokenAt, dispatchAt }) => {
		const h = await harness(attempt => attempt === 1
			? named ? rateLimit(0) : new Response('Busy', { status: 429 })
			: heartbeatStream([[firstTokenAt, { choices: [{ delta: { content: 'Recovered.' } }] }], [firstTokenAt, '[DONE]']]));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(dispatchAt + firstTokenAt);
			expect(await pending).toMatchObject({ content: 'Recovered.' });
			expect(h.dispatches).toEqual([{ at: 0, provider: owner }, {
				at: dispatchAt, provider: named ? { ...owner, ignore: ['Baidu'] } : owner,
			}]);
			expect(h.events('tick_failed')).toEqual([]);
		} finally { h.close(); }
	});

	it('ends endless heartbeats at the output deadline measured from dispatch', async () => {
		const cancel = vi.fn();
		const h = await harness(async () => {
			await new Promise(resolve => setTimeout(resolve, 50_000));
			return heartbeatStream([], cancel);
		});
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(providerStreamOutputTimeoutMs - 1);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(cancel).toHaveBeenCalledOnce();
			expect(await pending).toMatchObject({
				name: 'ProviderResponseInterruptedError',
				originalError: { kind: 'provider_stream_idle_timeout', timeoutMs: 240_000 },
			});
			expect(h.dispatches).toHaveLength(1);
			expect(h.events('provider_retry')).toEqual([]);
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});

	it('keeps reasoning and usage when output pauses until the renewed deadline', async () => {
		const reasoningAt = 100_000;
		const expiresAt = reasoningAt + providerStreamOutputTimeoutMs;
		const cancel = vi.fn();
		const h = await harness(() => heartbeatStream([
			[reasoningAt, { choices: [{ delta: { reasoning: 'Started thinking.' } }] }],
			[expiresAt - 10_000, { usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } }],
		], cancel));
		const bot = { id: 'bot', text, toolSettings: {}, tickSettings: { maxToolCallsPerTick: 1 } };
		Object.assign(h.runtime, {
			recordInferenceAttribution: () => undefined,
			ensureProviderPromptWithinBudget: async () => ({
				renderContext: testResultContext, allowedPromptTokens: 13_500, promptTokens: 100, requestMessages: messages,
				providerTools: toolDefinitionsForProviderRound(text),
			}),
		});
		try {
			const pending = h.run(() => h.runtime.runProviderLoop(bot, settings, 'run', [], { mode: 'normal', signal: h.controller.signal }));
			await vi.advanceTimersByTimeAsync(expiresAt - 1);
			expect(cancel).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			expect(cancel).toHaveBeenCalledOnce();
			expect(runtimeErrorCause(await pending)).toEqual({ kind: 'provider_stream_idle_timeout', timeoutMs: 240_000 });
			expect(h.dispatches).toHaveLength(1);
			expect(h.events('provider_retry')).toEqual([]);
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.events('reasoning_message')).toEqual([expect.objectContaining({ content: 'Started thinking.', status: 'interrupted' })]);
			expect(h.runtime.state.storage.sql.exec('SELECT total_tokens FROM provider_usage').toArray()).toEqual([{ total_tokens: 24 }]);
			const log = new AgentLogStore(h.runtime.state.storage);
			const request = log.request(h.runtime.state.storage.sql.exec("SELECT id FROM inference_requests WHERE purpose = 'loop'").one().id);
			expect(request.attempts[0]?.outcome).toMatchObject({ kind: 'interrupted', response: expect.stringContaining('Started thinking.') });
		} finally { h.close(); }
	});

	it('allows a stream with regular output to outlast the visit inactivity window', async () => {
		const h = await harness(() => new Response(new ReadableStream<Uint8Array>({
			start(stream) {
				const send = (data: string) => stream.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
				for (let i = 1; i <= 7; i++) setTimeout(() => send(JSON.stringify({
					choices: [{ delta: i % 2 ? { content: 'a' } : { reasoning: 'b' } }],
				})), i * 50_000);
				setTimeout(() => { send('[DONE]'); stream.close(); }, 355_000);
			},
		})));
		try {
			const pending = h.loop(owner);
			await vi.advanceTimersByTimeAsync(355_000);
			expect(await pending).toMatchObject({ content: 'aaaa' });
			expect(h.dispatches).toHaveLength(1);
			expect(h.events('tick_failed')).toEqual([]);
			expect(h.alarmErrors).toEqual([]);
		} finally { h.close(); }
	});
});
