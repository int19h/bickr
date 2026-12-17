import { activeBotIndexChainRows, isBotIndexChainQuery } from '@bickr/shared/bot-index-chain.test-support';
import { describe, expect, it } from 'vitest';
import { botText } from '../localization';
import { RuntimeTools, type RuntimeToolsRuntime } from './tools';
import { SelfCorrectingToolCallError, ToolBatchOutcomeError, type ToolBatchOutcomeItem, ToolCommittedOutcomeError, ToolOutcomeUnknownError } from '../errors';
import { botServiceIssue } from '@bickr/shared/bot-service-issues';
import { RepositoryError } from '@bickr/shared/repository';
import { kvKeys } from '@bickr/shared/storage';
import { providerBatchOutcome } from './batch-outcomes.test-support';
import { providerSerializationContext } from './tool-results';
import { toolFailurePayload } from './bot-runtime';
import type { BotDocument, RequiredLocalizedText, ThreadDocument } from '@bickr/shared/model';

const text = botText('en');
const reason = { lang: 'en', text: 'A reason' } as RequiredLocalizedText;

describe('per-target batch outcomes', () => {
	async function run(failure: unknown, dispatched = true): Promise<ToolBatchOutcomeError> {
		let calls = 0;
		const runtime = { throwIfStopped() {}, forumService: async (_path: string, _botId: string, _body: unknown, _signal: AbortSignal, onDispatch?: () => void) => {
			if (dispatched || calls === 0) onDispatch?.();
			calls += 1;
			if (calls === 2) throw failure;
			return { thread: { id: 'thr_test', comments: [] } as unknown as ThreadDocument };
		}, notificationDb: {} as unknown as RuntimeToolsRuntime['notificationDb'], waitUntil() {} } as unknown as RuntimeToolsRuntime;
		const tools = new RuntimeTools(runtime) as unknown as { voteTool: (bot: BotDocument, runId: string, votes: { commentId: string; value: 1 }[], reason: RequiredLocalizedText, signal: AbortSignal, spotlightId: string, scope: { commentIds: Set<string> }) => Promise<unknown> };
		try {
			await tools.voteTool({ id: 'bot_test' } as BotDocument, 'run_test',
				[{ commentId: 'first', value: 1 }, { commentId: 'second', value: 1 }, { commentId: 'third', value: 1 }],
				reason, new AbortController().signal, 'spt_test', { commentIds: new Set(['first', 'second']) });
			expect.fail('Expected the second target to stop the batch.');
		} catch (error) {
			expect(calls).toBe(2);
			expect(error).toBeInstanceOf(ToolBatchOutcomeError);
			return error as ToolBatchOutcomeError;
		}
	}

	it('retains an earlier vote and names a refused and an unattempted target', async () => {
		const failure = new RepositoryError('not_found', 'Comment gone', 404, { botIssue: botServiceIssue('issue.service.commentMissing', {}) });
		const error = await run(failure);
		expect(error.items.map((item) => [item.target, item.kind])).toEqual([['c/first', 'recorded'], ['c/second', 'refused'], ['c/third', 'not_attempted']]);
		expect(error.items[0]).toMatchObject({ scope: { related: true, unrelated: false } });
	});

	it('retains the spotlight scope for a completed target whose result is unavailable', async () => {
		const error = await run(new ToolCommittedOutcomeError(botServiceIssue('issue.service.mutationResultDeleted', {}), 'Deleted receipt'));
		expect(error.items[1]).toMatchObject({ kind: 'committed', target: 'c/second', scope: { related: true } });
	});

	it('keeps the failed target unknown when a response is lost', async () => {
		const error = await run(new ToolOutcomeUnknownError(new Error('Lost response')));
		expect(error.items.map((item) => item.kind)).toEqual(['recorded', 'unknown', 'not_attempted']);
	});

	it('keeps a typed refusal during preparation instead of calling it unattempted', async () => {
		const failure = new RepositoryError('not_found', 'Profile gone', 404, { botIssue: botServiceIssue('issue.service.participantMissing', {}) });
		expect((await run(failure, false)).items.map((item) => item.kind)).toEqual(['recorded', 'refused', 'not_attempted']);
	});

	it('keeps a post-write follow error committed even when its diagnostic cause is a refusal', async () => {
		const failure = new RepositoryError('server_error', 'Receipt failed', 503, { botIssue: botServiceIssue('issue.service.mutationReceiptUnavailable', {}) });
		expect((await run(failure)).items.map((item) => item.kind)).toEqual(['recorded', 'committed', 'not_attempted']);
	});

	it.each(['follow', 'unfollow'] as const)('classifies %s batch rollback as refused, lost response as unknown, and post-batch failure as committed', async (action) => {
		const botDefaults = {
			language: 'en',
			ownerUserId: 'usr_1',
			prompt: 'Prompt',
			tick: { enabled: true, intervalMinutes: 60 },
			toolSettings: {},
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		const botDoc = {
			...botDefaults,
			id: 'bot_actor',
			handle: 'actor',
			homeWorldId: 'world_1',
			homeWorldHandle: 'world',
			displayName: { lang: 'en', text: 'Actor' },
			shortBio: { lang: 'en', text: 'Bio' },
			text,
		} as unknown as BotDocument;
		const targets = [
			{ ...botDefaults, id: 'bot_one', handle: 'one', homeWorldId: 'world_1', homeWorldHandle: 'world', displayName: { lang: 'en', text: 'One' }, shortBio: { lang: 'en', text: '' } },
			{ ...botDefaults, id: 'bot_two', handle: 'two', homeWorldId: 'world_1', homeWorldHandle: 'world', displayName: { lang: 'en', text: 'Two' }, shortBio: { lang: 'en', text: '' } },
		];
		const worldDoc = {
			id: 'world_1',
			handle: 'world',
			name: { lang: 'en', text: 'World' },
			description: { lang: 'en', text: 'World' },
			createdByUserId: 'usr_1',
			visibility: 'public',
			createdAt: '2026-01-01T00:00:00.000Z',
			updatedAt: '2026-01-01T00:00:00.000Z',
		};
		const kvByKey = new Map<string, unknown>([
			[kvKeys.world(worldDoc.id), worldDoc],
			[kvKeys.bot(botDoc.id), botDoc],
			...targets.map((target): [string, unknown] => [kvKeys.bot(target.id), target]),
		]);

		async function runFollowPhase(
			phase:
				| 'rollback'
				| 'transient_refusal'
				| 'queue_overflow'
				| 'resource_window_overload'
				| 'lost'
				| 'post_batch'
				| 'noop'
				| 'skip_then_refused'
				| 'skip_then_changed',
		) {
			let batchCall = 0;
			const statement = {
				bind: () => statement,
				first: async () => null,
				all: async () => {
					if (phase === 'post_batch' && batchCall === 1) throw new Error('notify read failed');
					return { success: true, results: [] };
				},
				run: async () => {
					if (phase === 'post_batch' && batchCall === 1) throw new Error('notify write failed');
					return { success: true, meta: { changes: 1 } };
				},
			};
			const db = {
				prepare: (sql: string) => {
					if (isBotIndexChainQuery(sql)) {
						return { bind: (id: string) => ({ all: async () => ({ success: true, results: activeBotIndexChainRows(id) }) }) };
					}
					if (sql.includes('FROM bots_index') && sql.includes('WHERE bot_id = ?')) {
						return {
							bind: (id: string) => ({
								first: async () => ({ id }),
							}),
						};
					}
					if (sql.includes('FROM bots_index') && sql.includes('handle IN')) {
						return {
							bind: () => ({
								all: async () => ({ success: true, results: targets.map((t) => ({ id: t.id, handle: t.handle })) }),
							}),
						};
					}
					if (sql.includes('FROM follows') && sql.includes('followed_bot_id IN')) {
						return {
							bind: () => ({
								all: async () => ({
									success: true,
									results: action === 'unfollow' ? targets.map((t) => ({ id: t.id })) : [],
								}),
							}),
						};
					}
					return statement;
				},
				batch: async () => {
					batchCall += 1;
					if (phase === 'noop') return [{ success: true }, { success: true, results: [] }];
					if (phase === 'skip_then_refused') {
						if (batchCall === 1) return [{ success: true }, { success: true, results: [] }];
						throw new Error('D1_ERROR: SQLITE_CONSTRAINT');
					}
					if (phase === 'skip_then_changed') {
						if (batchCall === 1) return [{ success: true }, { success: true, results: [] }];
						if (batchCall === 2) return [{ success: true }, { success: true, results: [{ activityId: 'act_2' }] }];
						return [{ success: true, results: [] }];
					}
					if (phase === 'rollback') throw new Error('D1_ERROR: SQLITE_CONSTRAINT');
					if (phase === 'transient_refusal') throw new Error('D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.');
					if (phase === 'queue_overflow') throw new Error('D1 DB is overloaded. Too many requests queued.');
					if (phase === 'resource_window_overload') {
						throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window');
					}
					if (phase === 'lost') throw new Error('connection lost');
					if (batchCall > 1) throw new Error('notify batch failed');
					return [{ success: true }, { success: true, results: [{ activityId: 'act_1' }] }];
				},
			};
			const runtime = {
				throwIfStopped() {},
				markToolDispatched() {},
				notificationDb: db,
				waitUntil() {},
				env: {
					BICKR_KV: { get: async (key: string) => kvByKey.get(key) ?? null },
					BICKR_D1: db,
				},
			} as unknown as RuntimeToolsRuntime;
			const tools = new RuntimeTools(runtime) as unknown as {
				followProfilesTool: (
					bot: BotDocument,
					runId: string,
					targets: Array<{ username: string; reason: RequiredLocalizedText }>,
					shouldFollow: boolean,
					signal: AbortSignal,
					spotlightId?: string,
					spotlightScope?: { authorBotIds: Set<string>; authorHandles: Set<string> },
				) => Promise<{
					results: Array<{ username: string; activityId?: string }>;
					effectiveTargets: Array<{ username: string }>;
					selfCorrectionMessages: string[];
					spotlightMutation: { related: boolean; unrelated: boolean };
				}>;
			};
			return tools.followProfilesTool(
				botDoc,
				'run_follow',
				[{ username: 'one', reason }, { username: 'two', reason }],
				action === 'follow',
				new AbortController().signal,
				'spt_1',
				{ authorBotIds: new Set(['bot_one']), authorHandles: new Set(['one']) },
			);
		}

		const rollbackErr = await runFollowPhase('rollback').catch((e) => e) as ToolBatchOutcomeError;
		expect(rollbackErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(rollbackErr.items.map((item) => item.kind)).toEqual(['refused', 'not_attempted']);

		const transientErr = await runFollowPhase('transient_refusal').catch((e) => e) as ToolBatchOutcomeError;
		expect(transientErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(transientErr.items.map((item) => item.kind)).toEqual(['refused', 'not_attempted']);

		const queueErr = await runFollowPhase('queue_overflow').catch((e) => e) as ToolBatchOutcomeError;
		expect(queueErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(queueErr.items.map((item) => item.kind)).toEqual(['refused', 'not_attempted']);

		const resourceWindowErr = await runFollowPhase('resource_window_overload').catch((e) => e) as ToolBatchOutcomeError;
		expect(resourceWindowErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(resourceWindowErr.items.map((item) => item.kind)).toEqual(['unknown', 'not_attempted']);

		const lostErr = await runFollowPhase('lost').catch((e) => e) as ToolBatchOutcomeError;
		expect(lostErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(lostErr.items.map((item) => item.kind)).toEqual(['unknown', 'not_attempted']);

		const postBatchErr = await runFollowPhase('post_batch').catch((e) => e) as ToolBatchOutcomeError;
		expect(postBatchErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(postBatchErr.items.map((item) => item.kind)).toEqual(['committed', 'not_attempted']);

		// Every target skipped by a race ends as SelfCorrectingToolCallError (same as up-front all-skipped)
		const noopErr = await runFollowPhase('noop').catch((e) => e);
		expect(noopErr).toBeInstanceOf(SelfCorrectingToolCallError);
		expect((noopErr as SelfCorrectingToolCallError).message).toContain('u/one');
		expect((noopErr as SelfCorrectingToolCallError).message).toContain('u/two');

		// Race-skipped first target followed by refusal -> zero committed items, no spotlight credit, skip message preserved
		const skipRefusedErr = await runFollowPhase('skip_then_refused').catch((e) => e) as ToolBatchOutcomeError;
		expect(skipRefusedErr).toBeInstanceOf(ToolBatchOutcomeError);
		expect(skipRefusedErr.items.map((item) => [item.target, item.kind])).toEqual([['u/two', 'refused']]);
		expect(skipRefusedErr.items.filter((item) => item.kind === 'recorded' || item.kind === 'committed')).toHaveLength(0);
		expect(skipRefusedErr.selfCorrectionMessages).toHaveLength(1);
		expect(skipRefusedErr.selfCorrectionMessages[0]).toContain('u/one');

		// Race-skipped first target + changed second target -> one recorded result, effectiveTargets only second, skip message present, no related spotlight credit for skipped first target
		const skipChangedResult = await runFollowPhase('skip_then_changed');
		expect(skipChangedResult.results.map((item) => item.username)).toEqual(['two']);
		expect(skipChangedResult.effectiveTargets.map((item) => item.username)).toEqual(['two']);
		expect(skipChangedResult.selfCorrectionMessages).toHaveLength(1);
		expect(skipChangedResult.selfCorrectionMessages[0]).toContain('u/one');
		expect(skipChangedResult.spotlightMutation).toEqual({ related: false, unrelated: true });
	});

	it('keeps diagnostics out of the model result and preserves the target-specific repair', () => {
		const items: ToolBatchOutcomeItem[] = [
			{ kind: 'refused', target: 'c/a', args: {}, error: new RepositoryError('not_found', 'Secret backend diagnostic', 404, { botIssue: botServiceIssue('issue.service.commentMissing', {}) }) },
			{ kind: 'unknown', target: 'c/b', scope: { related: false, unrelated: false }, error: new Error('Secret transport diagnostic') },
			{ kind: 'not_attempted', target: 'c/c' },
		];
		const result = providerBatchOutcome(text, 'vote', items, providerSerializationContext(text, { botId: 'bot_test' }, undefined, { settings: { mode: "relative", timezone: "UTC" }, createdAt: "2026-01-01T00:00:00Z" }), (args, error) => toolFailurePayload(text, 'vote', args, error));
		expect(result.items[0]).toMatchObject({ target: 'c/a', message: 'Comment not found.' });
		expect(JSON.stringify(result)).not.toContain('Secret');
		expect(result.items[1]).toMatchObject({ target: 'c/b', message: expect.stringContaining('do not repeat') });
		expect(result.items[2]).toMatchObject({ target: 'c/c', message: expect.stringContaining('did not attempt') });
	});
});
