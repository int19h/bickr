import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { addInternalServiceAuthHeader, internalServiceUrl } from '@bickr/shared/internal-service';
import { kvKeys } from '@bickr/shared/storage';
import { markBotSeenContent, seenItemsFromToolResultEnvelope } from '@bickr/shared/social';
import { botById, rawBotById } from '@bickr/shared/repository';
import type { D1DatabaseLike } from '@bickr/shared/storage';
import type { ToolResultEnvelope } from '@bickr/shared/tool-results';
import { RunLiveness, runInactivityMs } from '../workers/agent-runtime/src/runtime/run-liveness';
import { botText } from '../workers/agent-runtime/src/localization';
import { authCookie, createBotForTest, createCommentForTest, createForumForTest, createThreadForTest, seedWorld, testEnv, userIdForHandle } from './helpers/index-harness';
import { duringMaintenance } from './helpers/maintenance';
import { interceptD1 } from './helpers/visit-recorder';

/**
 * Tool bookkeeping after a Spotlight result: the owner notice goes through the
 * pending store, and the seen rows go to D1 under a cleanup deadline that
 * outlives Stop. These tests make sure that no seen row lands after Stop
 * released the visit, also while maintenance is on.
 */

const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

function internalPost(path: string): Request {
	const headers = new Headers({ 'content-type': 'application/json', 'x-bickr-scheduler': '1' });
	addInternalServiceAuthHeader(headers, 'test-internal-service-secret');
	return new Request(internalServiceUrl(path), { method: 'POST', headers, body: '{}' });
}

const drainQuery = "SELECT COUNT(*) AS count FROM bot_runtime_index WHERE active_run_id IS NOT NULL OR status = 'running' OR (lease_expires_at IS NOT NULL AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

type SpotlightTool = 'reply_to_comment' | 'make_additional_reply_to_the_same_comment' | 'create_thread';

describe('seen rows from Spotlight tool bookkeeping', () => {
	it.each<{ tool: SpotlightTool; maintenance: boolean }>([
		{ tool: 'reply_to_comment', maintenance: true },
		{ tool: 'make_additional_reply_to_the_same_comment', maintenance: true },
		{ tool: 'create_thread', maintenance: true },
		{ tool: 'reply_to_comment', maintenance: false },
	])('writes no seen row after Stop releases the visit: $tool, maintenance $maintenance', async ({ tool, maintenance }) => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const suffix = crypto.randomUUID().slice(0, 8);
		const bot = await createBotForTest(cookie, `seen-stop-${suffix}`, { enabled: true });
		const author = await createBotForTest(cookie, `seen-author-${suffix}`);
		const forum = await createForumForTest(cookie, `seen-forum-${suffix}`);
		const created = await createThreadForTest(forum.id, author.id, 'Seen thread', 'Root content.');
		const comment = await createCommentForTest(created.id, bot.id, 'Participant comment.');
		const document = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const { revision } = await rawBotById(testEnv.BICKR_KV, testEnv.BICKR_D1, bot.id);
		const ownerUserId = await userIdForHandle('octocat');
		const db = testEnv.BICKR_D1;
		const runId = crypto.randomUUID();
		const spotlightId = `spt_seen_${crypto.randomUUID()}`;
		const now = new Date().toISOString();
		await db.prepare(`INSERT INTO spotlight_deliveries (
			spotlight_id, user_id, bot_id, world_id, forum_id, thread_id, target_type,
			target_ids_json, focus_text, injected_text, status, error_message, created_at
		) VALUES (?, ?, ?, ?, ?, ?, 'thread', ?, NULL, 'Injected text', 'injected', NULL, ?)`)
			.bind(spotlightId, ownerUserId, bot.id, bot.homeWorldId, forum.id, created.id, JSON.stringify([created.id]), now).run();
		await db.prepare("UPDATE bot_runtime_index SET status = 'running', active_run_id = ?, active_run_trigger = 'spotlight', lease_expires_at = ? WHERE bot_id = ?")
			.bind(runId, new Date(Date.now() + runInactivityMs).toISOString(), bot.id).run();
		const thread = await testEnv.BICKR_KV.get<Extract<ToolResultEnvelope, { kind: 'thread_created' }>['thread']>(kvKeys.thread(created.id), 'json');
		const envelope: ToolResultEnvelope = tool === 'create_thread'
			? { kind: 'thread_created', thread: thread! }
			: { kind: 'comment_created', thread: thread!, comment: thread!.comments.find(entry => entry.id === comment.id)! };
		const seenItems = seenItemsFromToolResultEnvelope(envelope);
		expect(seenItems.length).toBeGreaterThan(0);
		const stub = namespace.get(namespace.idFromName(bot.id));
		const noticeRefused = Promise.withResolvers<void>();
		const releaseRefusal = Promise.withResolvers<void>();
		const seenDispatches: string[] = [];
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		try {
			await runInDurableObject(stub, async (instance, state) => {
				const runtime = instance as unknown as {
					env: { BICKR_D1: D1DatabaseLike };
					activeAbortController: AbortController | null;
					activeRunId: string | null;
					withRunExecution<T>(runId: string, signal: AbortSignal, operation: () => T): T;
					finishToolBookkeeping(bot: typeof document, runId: string, result: unknown): Promise<void>;
					fetch(request: Request): Promise<Response>;
				};
				const original = runtime.env;
				let refused = false;
				// The first notice write waits until the test has stopped the visit, and
				// then D1 refuses it. The bookkeeping continues after the release.
				const wrapped = interceptD1(original.BICKR_D1 as unknown as D1Database, async sqls => {
					const sql = sqls.join(' ');
					if (sql.includes('INTO human_notifications') && !refused) {
						refused = true;
						noticeRefused.resolve();
						await releaseRefusal.promise;
						throw new D1OverloadError('queue_full', new Error('D1 DB is overloaded. Too many requests queued.'));
					}
					if (sql.includes('INSERT INTO bot_seen_content')) seenDispatches.push(sql);
				});
				runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(wrapped, { random: () => 0.99, sleep: async () => {} }) as unknown as D1DatabaseLike };
				try {
					await new RunLiveness(state.storage).begin({ botId: bot.id, runId, trigger: 'spotlight', intervalMs: 60_000, claimToken: null, failureIdentity: { participantRevision: revision } });
					runtime.activeAbortController = new AbortController();
					runtime.activeRunId = runId;
					const result = { name: tool, result: { ok: true }, providerResult: { ok: true }, envelope, bookkeeping: { seenItems, spotlightId } };
					const pending = runtime.withRunExecution(runId, runtime.activeAbortController.signal,
						() => runtime.finishToolBookkeeping({ ...document, text: botText('en') } as typeof document, runId, result));
					await noticeRefused.promise;
					if (maintenance) {
						const stamp = new Date().toISOString();
						await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(stamp, stamp).run();
					}
					const stopped = await runtime.fetch(internalPost(`/bots/${encodeURIComponent(bot.id)}/stop`));
					expect(stopped.status).toBe(200);
					expect(new RunLiveness(state.storage).read()).toBeNull();
					expect(await db.prepare(drainQuery).first()).toEqual({ count: 0 });
					releaseRefusal.resolve();
					await pending;
					expect(seenDispatches).toEqual([]);
					expect(await db.prepare('SELECT COUNT(*) AS count FROM bot_seen_content WHERE bot_id = ? AND source_id = ?').bind(bot.id, runId).first())
						.toEqual({ count: 0 });
					expect(await db.prepare(drainQuery).first()).toEqual({ count: 0 });
					// The owner notice retries on its own, apart from the visit. Maintenance
					// holds it in the pending store. Without maintenance the retry sends it.
					expect(state.storage.sql.exec('SELECT COUNT(*) AS count FROM pending_owner_notices').one()).toEqual({ count: maintenance ? 1 : 0 });
				} finally {
					runtime.env = original;
				}
			});
		} finally {
			releaseRefusal.resolve();
			if (prior) await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior.enabled, prior.activated_at, prior.updated_at).run();
		}
	}, 30_000);
});

describe('the seen-content upsert', () => {
	it('writes nothing while maintenance is on, and writes once maintenance ends', async () => {
		const db = testEnv.BICKR_D1;
		const botId = `bot_seen_mnt_${crypto.randomUUID()}`;
		const items = [{ type: 'thread' as const, id: 'thr_seen_mnt' }, { type: 'comment' as const, id: 'cmt_seen_mnt' }];
		const count = async () => (await db.prepare('SELECT COUNT(*) AS count FROM bot_seen_content WHERE bot_id = ?').bind(botId).first<{ count: number }>())?.count;
		await duringMaintenance(db, () => markBotSeenContent(db, botId, items, 'tool:reply_to_comment', 'run-held'));
		expect(await count()).toBe(0);
		await markBotSeenContent(db, botId, items, 'tool:reply_to_comment', 'run-open');
		expect(await count()).toBe(2);
	});
});
