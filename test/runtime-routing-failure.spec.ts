import { env, evictDurableObject, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rawBotById } from '@bickr/shared/repository';
import { ExclusiveOperationQueue } from '@bickr/shared/exclusive-operation-queue';
import {
	accountDefaultConfigurationId,
	botConfigurationId,
	insertAccountDefaultConfigurationStatement,
	insertFixedConfigurationStatement,
	loadInferenceConfigurationPath,
} from '@bickr/shared/inference-configuration-repository';
import type { InferenceConfigurationOverridePatch } from '@bickr/shared/inference-configuration';
import type { JsonObject } from '@bickr/shared/model';
import { handleAgentRuntimeRequest } from '../workers/agent-runtime/src/routes';
import type { LocalizedProviderSettings } from '../workers/agent-runtime/src/provider-requests';
import { RunLiveness } from '../workers/agent-runtime/src/runtime/run-liveness';
import {
	authCookie, contextFor, createBotForTest, jsonRequest, seedWorld, testEnv, userIdForHandle, patchBot,
} from './helpers/index-harness';
import allowed from './fixtures/openrouter-routing/allowed.json';
import ignored from './fixtures/openrouter-routing/ignored-single.json';
import toolCompatibility from './fixtures/openrouter-routing/tool-compatibility.json';

const day = 86_400_000;
const minute = 60_000;
const model = 'meta/muse-spark-1.3-contributor';
const pins = { only: ['google-ai-studio/flex', 'google-vertex/global/flex'], ignore: ['Baidu'] };
const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
type LocalRuntime = {
	env: Parameters<typeof handleAgentRuntimeRequest>[1] & { USER_BOTS?: object };
	runTick(botId: string, trigger: 'manual', options: object): Promise<{ kind: 'run'; run: { status: string; runId: string } }>;
	callProvider(settings: LocalizedProviderSettings, messages: unknown[], tools: unknown[], runId: string, seq: number, signal: AbortSignal, botId: string): Promise<unknown>;
	runProviderLoop(bot: { id: string }, settings: LocalizedProviderSettings, runId: string, messages: unknown[], context: { signal: AbortSignal }): Promise<unknown>;
	clearHistory(botId: string): Promise<unknown>;
};

function allowedError(): Response {
	return Response.json(allowed, { status: 404 });
}

function ignoredError(): Response {
	return Response.json(ignored, { status: 404 });
}

function toolCompatibilityError(): Response {
	return Response.json(toolCompatibility, { status: 404 });
}

async function fixture(handle: string, routing: JsonObject = pins) {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const participant = await createBotForTest(cookie, handle, { enabled: true });
	const interval = await patchBot(contextFor<typeof patchBot>(
		jsonRequest(`http://example.com/api/me/bots/${participant.id}`, 'PATCH', { tickSettings: { intervalSeconds: day / 1_000 } }, cookie),
		{ botId: participant.id },
	));
	expect(interval.status, await interval.clone().text()).toBe(200);
	const ownerId = await userIdForHandle('octocat');
	const db = testEnv.BICKR_D1;
	const root = await accountDefaultConfigurationId(ownerId);
	const fixed = await botConfigurationId(participant.id);
	const time = new Date().toISOString();
	if (!await db.prepare('SELECT configuration_id FROM inference_configurations WHERE configuration_id = ?').bind(root).first()) {
		await insertAccountDefaultConfigurationStatement(db, { configurationId: root, ownerUserId: ownerId, now: time }).run();
	}
	if (!await db.prepare('SELECT configuration_id FROM inference_configurations WHERE configuration_id = ?').bind(fixed).first()) {
		await insertFixedConfigurationStatement(db, {
			kind: 'bot', configurationId: fixed, ownerUserId: ownerId, parentId: root, botId: participant.id, now: time,
		}).run();
	}
	await db.prepare('UPDATE inference_graph_users SET writer_version = 1, cutover_version = 1, verified_cutover_at = ? WHERE owner_user_id = ?')
		.bind(time, ownerId).run();
	const coordinatorQueue = new ExclusiveOperationQueue();
	const edit = async (
		configurationId: string, overrides: InferenceConfigurationOverridePatch,
		credential?: { mode: 'value'; secret: string },
	) => {
		const [current] = await loadInferenceConfigurationPath(db, ownerId, configurationId);
		const response = await handleAgentRuntimeRequest(
			new Request(`https://agent.internal/users/${ownerId}/inference-configurations/${configurationId}`, {
				method: 'PATCH',
				headers: { 'content-type': 'application/json', 'x-bickr-user-id': ownerId },
				body: JSON.stringify({ expectedRevision: current.revision, overrides, credential }),
			}),
			testEnv as unknown as LocalRuntime['env'],
			{ ownerUserId: ownerId, objectId: 'test-owner', queue: coordinatorQueue },
		);
		expect(response.status, await response.text()).toBe(200);
		return (await loadInferenceConfigurationPath(db, ownerId, configurationId))[0];
	};
	await edit(root, {
		model: { kind: 'value', value: model }, providerRouting: { kind: 'value', value: routing },
	}, { mode: 'value', secret: 'local-fixture-key' });
	const initial = await rawBotById(testEnv.BICKR_KV, db, participant.id);
	const stub = namespace.get(namespace.idFromName(participant.id));
	const patches: Array<{ revision: string | null; status: number }> = [];
	const wire: Array<{ model: string; provider?: JsonObject }> = [];
	const notices = () => db.prepare(
		"SELECT event_key, title, body FROM human_notifications WHERE target_id = ? AND notification_type = 'bot_runtime_failed' ORDER BY event_key",
	).bind(participant.id).all<{ event_key: string; title: string; body: string }>().then(result => result.results);
	const pauseNotices = async () => (await notices()).filter(notice => notice.event_key.startsWith('bot_routing_paused:'));
	const start = Date.now();
	let terminalTime = start;
	vi.spyOn(Date, 'now').mockImplementation(() => terminalTime);

	return {
		participant, initial, root, fixed, edit, patches, wire, notices, pauseNotices,
		document: () => rawBotById(testEnv.BICKR_KV, db, participant.id),
		index: () => db.prepare('SELECT enabled, status, next_due_at FROM bot_runtime_index WHERE bot_id = ?').bind(participant.id)
			.first<{ enabled: number; status: string; next_due_at: string }>(),
		state: () => runInDurableObject(stub, (_, state) => {
			const row = state.storage.sql.exec<{ value_json: string }>(
				"SELECT value_json FROM runtime_state WHERE key = 'run_failure_streak_v1'",
			).toArray()[0];
			return row ? JSON.parse(row.value_json) : undefined;
		}),
		event: (runId: string) => runInDurableObject(stub, (_, state) => JSON.parse(state.storage.sql.exec<{ payload_json: string }>(
			"SELECT payload_json FROM events WHERE run_id = ? AND type = 'tick_failed'", runId,
		).one().payload_json)),
		resetHistory: () => runInDurableObject(stub, instance => (instance as unknown as LocalRuntime).clearHistory(participant.id)),
		restart: () => evictDurableObject(stub),
		editDocument: async () => {
			const response = await patchBot(contextFor<typeof patchBot>(
				jsonRequest(`http://example.com/api/me/bots/${participant.id}`, 'PATCH', { shortBio: 'New bio.' }, cookie),
				{ botId: participant.id },
			));
			expect(response.status, await response.clone().text()).toBe(200);
		},
		runAt: (offset: number, reply: (attempt: number) => Response = allowedError, outcome: 'failure' | 'success' = 'failure') =>
			runInDurableObject(stub, async (instance, state) => {
				const runtime = instance as unknown as LocalRuntime;
				const originalEnv = runtime.env;
				const runProviderLoop = runtime.runProviderLoop;
				let attempts = 0;
				terminalTime = start + offset;
				vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
					const request = JSON.parse(String(init.body));
					wire.push({ model: request.model, provider: request.provider });
					return reply(++attempts);
				}));
				runtime.env = {
					...originalEnv,
					USER_BOTS: {
						idFromName: (name: string) => name,
						get: (name: string) => ({
							fetch: async (request: Request) => {
								expect(await pauseNotices()).toHaveLength(0);
								const response = await handleAgentRuntimeRequest(request, originalEnv, { ownerUserId: name, objectId: 'test-owner', queue: coordinatorQueue });
								patches.push({ revision: request.headers.get('if-match'), status: response.status });
								return response;
							},
						}),
					},
				};
				runtime.runProviderLoop = async (bot, settings, runId, _messages, context) => {
					if (outcome === 'success') return { logOffCalled: true, spotlightMutationCount: 0, toolCallCount: 0 };
					return runtime.callProvider(settings, [{ role: 'user', content: 'Act.' }], [], runId, 1, context.signal, bot.id);
				};
				try {
					// A manual visit always has a run, never a Spotlight no-visit answer.
					const { run: result } = await runtime.runTick(participant.id, 'manual', {});
					const saved = new RunLiveness(state.storage).read();
					expect(saved).toBeNull();
					return result;
				} finally {
					vi.unstubAllGlobals();
					runtime.runProviderLoop = runProviderLoop;
					runtime.env = originalEnv;
				}
			}),
		due: (offset: number, delay: number) => new Date(start + offset + delay).toISOString(),
		alarm: () => runDurableObjectAlarm(stub),
	};
}

afterEach(() => vi.restoreAllMocks());

describe('terminal routing failures and owner pauses', () => {
	it('pauses at exactly 24 hours and sends the fixture A text after a confirmed coordinator PATCH', async () => {
		const h = await fixture('routing-day');
		expect(await h.runAt(0)).toMatchObject({ status: 'failed' });
		expect(await h.runAt(day - 1)).toMatchObject({ status: 'failed' });
		expect(h.patches).toEqual([]);
		const result = await h.runAt(day);
		expect(result.status).toBe('failed');
		expect(h.patches).toEqual([{ revision: String(h.initial.revision), status: 200 }]);
		expect(await h.index()).toMatchObject({ enabled: 0, next_due_at: null });
		expect(await h.event(result.runId)).toMatchObject({
			pauseRequested: true, reason: 'persistent_routing_failure',
			routingFailure: {
				key: { requestedModel: model, step: 'allowed_providers', only: pins.only },
				retry: { kind: 'owner' },
				requestedProviders: pins.only,
				availableProviders: ['meta'],
			},
		});
		expect(await h.pauseNotices()).toEqual([{
			event_key: `bot_routing_paused:${h.participant.id}:${result.runId}`,
			title: 'Routing Day paused after a provider routing failure',
			body: 'Bickr paused u/routing-day because its routing excluded every provider of meta/muse-spark-1.3-contributor for a day. Requested providers were google-ai-studio/flex, google-vertex/global/flex. Available providers were meta.',
		}]);
		expect((await h.notices()).filter(row => row.event_key.startsWith('bot_runtime_failed:'))).toHaveLength(3);
		expect((await h.notices()).find(row => row.event_key === `bot_runtime_failed:${h.participant.id}:${result.runId}`)?.body).not.toContain('paused');
		await h.alarm();
		expect(await h.pauseNotices()).toHaveLength(1);
	});

	it('pauses after 24 hours of tool-compatibility failures with cause-specific owner text', async () => {
		const h = await fixture('routing-tools');
		expect(await h.runAt(0, toolCompatibilityError)).toMatchObject({ status: 'failed' });
		expect(await h.runAt(day - 1, toolCompatibilityError)).toMatchObject({ status: 'failed' });
		expect(h.patches).toEqual([]);
		const result = await h.runAt(day, toolCompatibilityError);
		expect(result.status).toBe('failed');
		expect(h.patches).toEqual([{ revision: String(h.initial.revision), status: 200 }]);
		expect(await h.index()).toMatchObject({ enabled: 0, next_due_at: null });
		const event = await h.event(result.runId);
		expect(event).toMatchObject({
			pauseRequested: true, reason: 'persistent_routing_failure',
			routingFailure: {
				key: { requestedModel: model, step: 'tool_compatibility', only: pins.only, ignore: pins.ignore },
				retry: { kind: 'owner' },
			},
		});
		expect(event.message).toBe(
			`No available provider of ${model} supports tools. A participant needs tools for its visits. The configured provider restriction can be the cause; choose another model or change the provider routing.`,
		);
		expect(event.message).not.toContain('No endpoints found');
		expect(await h.pauseNotices()).toEqual([{
			event_key: `bot_routing_paused:${h.participant.id}:${result.runId}`,
			title: 'Routing Tools paused after a provider routing failure',
			body: `Bickr paused u/routing-tools because no available provider of ${model} supports tools, and the failure persisted for a day. A participant needs tools for its visits. The configured provider restriction can be the cause; choose another model or change the provider routing, and then resume it.`,
		}]);
		const ordinary = (await h.notices()).find(row => row.event_key === `bot_runtime_failed:${h.participant.id}:${result.runId}`);
		expect(ordinary?.body).toContain(event.message);
		expect(ordinary?.body).not.toContain('No endpoints found');
	});

	it('uses model-only advice for an unrestricted tool-compatibility pause', async () => {
		const h = await fixture('routing-tools-open', {});
		await h.runAt(0, toolCompatibilityError);
		const result = await h.runAt(day, toolCompatibilityError);
		const message = `No available provider of ${model} supports tools. A participant needs tools for its visits. Choose another model.`;
		expect((await h.event(result.runId)).message).toBe(message);
		expect(await h.pauseNotices()).toEqual([{
			event_key: `bot_routing_paused:${h.participant.id}:${result.runId}`,
			title: 'Routing Tools Open paused after a provider routing failure',
			body: `Bickr paused u/routing-tools-open because no available provider of ${model} supports tools, and the failure persisted for a day. A participant needs tools for its visits. Choose another model, and then resume it.`,
		}]);
	});

	it.each(['model', 'step', 'pin', 'ignored-step pin', 'owner ignore'] as const)('starts a new routing period when the %s changes', async change => {
		const h = await fixture(`routing-change-${change.replace(' ', '-')}`);
		const firstReply = change === 'ignored-step pin' || change === 'owner ignore' ? ignoredError : allowedError;
		const nextReply = change === 'step' ? ignoredError : firstReply;
		expect((await h.runAt(0, firstReply)).status).toBe('failed');
		const old = await h.state();
		if (change === 'model') await h.edit(h.root, { model: { kind: 'value', value: 'different/requested-model' } });
		if (change.includes('pin')) {
			await h.edit(h.root, { providerRouting: { kind: 'value', value: { only: ['different/pin'], ignore: pins.ignore } } });
		}
		if (change === 'owner ignore') {
			await h.edit(h.root, { providerRouting: { kind: 'value', value: { only: pins.only, ignore: ['Other provider'] } } });
		}
		expect((await h.document()).revision).toBe(h.initial.revision);
		expect((await h.runAt(day, nextReply)).status).toBe('failed');
		expect(h.patches).toEqual([]);
		const updated = await h.state();
		expect(updated.identity).toEqual(old.identity);
		expect(updated.failures).toBe(2);
		expect(updated.routing.firstFailedAt - old.routing.firstFailedAt).toBe(day);
		expect(updated.routing.key).not.toEqual(old.routing.key);
		expect((await h.runAt(2 * day, nextReply)).status).toBe('failed');
		expect(h.patches).toEqual([{ revision: String(h.initial.revision), status: 200 }]);
	});

	it('uses only set membership in the key and ignores response model and availability changes', async () => {
		const h = await fixture('routing-set');
		await h.runAt(0);
		await h.edit(h.root, { providerRouting: {
			kind: 'value', value: { only: [pins.only[1]!, pins.only[0]!, pins.only[1]!], ignore: ['changed-ignore'] },
		} });
		const error = { ...allowed.error, metadata: { ...allowed.error.metadata, available_providers: ['changed-response-provider'] } };
		const result = await h.runAt(day, () => new Response(`data: ${JSON.stringify({ model: 'different/response-model', error })}\n\n`));
		expect(result.status).toBe('failed');
		expect(h.patches).toHaveLength(1);
		expect(await h.event(result.runId)).toMatchObject({
			routingFailure: { key: { requestedModel: model, only: pins.only }, availableProviders: ['changed-response-provider'] },
		});
		expect(h.wire.at(-1)?.model).toBe(model);
	});

	it.each(['other failure', 'unknown step', 'retry-added ignores'] as const)('clears the routing period on %s', async kind => {
		const h = await fixture(`routing-clear-${kind.split(' ')[0]}`);
		await h.runAt(0);
		const failed = await h.runAt(day / 2, attempt => {
			if (kind === 'unknown step') return Response.json({ error: {
				...allowed.error, metadata: { ...allowed.error.metadata, failed_routing_step: 'Filter by Future Providers' },
			} }, { status: 404 });
			if (kind === 'other failure') return new Response('Bad request', { status: 400 });
			return attempt === 5 ? ignoredError() : Response.json({ error: {
				code: 429, metadata: { provider_name: `Other ${attempt}`, provider_error_code: 'rate_limited' },
			} }, { status: 429 });
		});
		expect(failed.status).toBe('failed');
		expect(await h.state()).not.toHaveProperty('routing');
		const event = await h.event(failed.runId);
		expect(event).not.toHaveProperty('routingFailure');
		if (kind === 'unknown step') expect(event.cause.cause.providerError.routingStep)
			.toEqual({ kind: 'unknown', value: 'Filter by Future Providers' });
		if (kind === 'retry-added ignores') expect(event.cause).toMatchObject({
			attempts: 5, cause: { status: 404, routingAttempt: { retry: { kind: 'retry_added' } } },
		});
		await h.runAt(day);
		expect(h.patches).toEqual([]);
	});
});

it.each(['before', 'after'] as const)('resets due times across restart %s an owner edit, a fixed inference edit, and history reset', async restart => {
	const h = await fixture(`routing-streak-${restart}`);
	await h.runAt(0);
	expect(await h.index()).toMatchObject({ next_due_at: h.due(0, 5 * minute) });
	await h.runAt(minute);
	expect(await h.index()).toMatchObject({ next_due_at: h.due(minute, 10 * minute) });
	if (restart === 'before') await h.restart();
	await h.editDocument();
	if (restart === 'after') await h.restart();
	const changed = await h.document();
	expect(changed.revision).toBeGreaterThan(h.initial.revision);
	await h.runAt(2 * minute);
	expect(await h.index()).toMatchObject({ next_due_at: h.due(2 * minute, 5 * minute) });
	await h.runAt(3 * minute);
	expect(await h.index()).toMatchObject({ next_due_at: h.due(3 * minute, 10 * minute) });
	const updated = await h.edit(h.fixed, { temperature: { kind: 'value', value: 0.42 } });
	expect((await h.document()).revision).toBe(changed.revision);
	await h.runAt(4 * minute);
	expect(await h.state()).toMatchObject({
		identity: { participantRevision: changed.revision, fixedConfiguration: { id: h.fixed, revision: updated.revision } },
		failures: 1,
	});
	expect(await h.index()).toMatchObject({ next_due_at: h.due(4 * minute, 5 * minute) });
	await h.resetHistory();
	expect(await h.state()).toBeUndefined();
	await h.runAt(5 * minute);
	expect(await h.state()).toMatchObject({ failures: 1 });
	expect(await h.runAt(6 * minute, allowedError, 'success')).toMatchObject({ status: 'completed' });
	expect(await h.state()).toBeUndefined();
	expect(await h.index()).toMatchObject({ next_due_at: h.due(6 * minute, day) });
});
