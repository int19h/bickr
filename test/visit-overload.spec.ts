import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceBusyMessage, serviceBusyUnknownOutcomeMessage } from '@bickr/shared/d1-errors';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { d1OverloadMessage, interceptD1, recordVisit, visitFixture } from './helpers/visit-recorder';
import { ownerNoticeMaxAgeMs } from '../workers/agent-runtime/src/runtime/pending-owner-notices';
import { testEnv } from './helpers/index-harness';

afterEach(() => vi.restoreAllMocks());

const overload = () => new Error(d1OverloadMessage);
const leaseRenewal = 'UPDATE bot_runtime_index SET lease_expires_at = ?';

async function runtimeRow(botId: string) {
	return testEnv.BICKR_D1.prepare('SELECT enabled, status, active_run_id AS activeRunId, lease_expires_at AS leaseExpiresAt, next_due_at AS nextDueAt, last_error AS lastError FROM bot_runtime_index WHERE bot_id = ?')
		.bind(botId).first<{ enabled: number; status: string; activeRunId: string | null; leaseExpiresAt: string | null; nextDueAt: string | null; lastError: string | null }>();
}

async function failureNotifications(botId: string) {
	const rows = await testEnv.BICKR_D1.prepare(`SELECT event_key AS eventKey FROM human_notifications WHERE notification_type = 'bot_runtime_failed' AND source_id = ?`)
		.bind(botId).all<{ eventKey: string }>();
	return rows.results ?? [];
}

describe('D1 overload during a visit', () => {
	it('reports an overload-only failure as temporary, keeps the participant running, and keeps its failure streak', async () => {
		const fixture = await visitFixture('busy');
		const startedAt = Date.now();
		// Every lease renewal is refused, so the visit cannot go on. It is a write,
		// so the boundary does not retry it.
		const { outcome } = await recordVisit(fixture.participant.id, [], { faults: [{ sql: leaseRenewal, times: 1_000, error: overload }] });
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'failed', error: serviceBusyMessage });
		expect(outcome.events.at(-1)).toMatchObject({ type: 'tick_failed', payload: expect.objectContaining({ message: serviceBusyMessage }) });
		expect(outcome.events.at(-1)!.payload.pauseRequested).toBeUndefined();
		// No failure streak, so the next visit is due after the base failure delay.
		expect(outcome.runtimeState.run_failure_streak_v1).toBeUndefined();
		const row = await runtimeRow(fixture.participant.id);
		expect(row).toMatchObject({ enabled: 1, status: 'failed', activeRunId: null, lastError: serviceBusyMessage });
		const due = Date.parse(row!.nextDueAt!) - startedAt;
		expect(due).toBeGreaterThanOrEqual(5 * 60_000 - 1_000);
		expect(due).toBeLessThanOrEqual(5 * 60_000 + 60_000);
		// No "check the loop log and inference settings" notice to the owner.
		expect(await failureNotifications(fixture.participant.id)).toEqual([]);
	});

	it('still counts a failure that is not an overload and still notifies the owner', async () => {
		const fixture = await visitFixture('broken');
		const { outcome } = await recordVisit(fixture.participant.id, [], {
			faults: [
				{ sql: leaseRenewal, times: 1_000, error: () => new Error('D1_ERROR: no such column: lease_expires_at') },
				// The owner notification survives one overload.
				{ sql: 'INSERT OR IGNORE INTO human_notifications', times: 1, error: overload },
			],
		});
		expect(outcome.run.status).toBe('failed');
		expect(outcome.runtimeState.run_failure_streak_v1).toMatchObject({ failures: 1 });
		expect(await failureNotifications(fixture.participant.id)).toHaveLength(1);
		const failed = outcome.events.find(event => event.type === 'tick_failed');
		expect(failed?.payload.diagnostics).toBeUndefined();
	});

	it('releases the run and exports usage when each cleanup write meets one overload', async () => {
		const fixture = await visitFixture('cleanup');
		const { outcome, calls } = await recordVisit(fixture.participant.id, [], {
			faults: [
				{ sql: 'UPDATE bot_runtime_index SET admission_token = ?', times: 1, error: overload },
				{ sql: 'INSERT INTO bot_inference_usage', times: 1, error: overload },
			],
		});
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'completed' });
		expect(calls.filter(call => call.sql.includes('UPDATE bot_runtime_index SET admission_token = ?'))).toHaveLength(2);
		expect(calls.filter(call => call.sql.includes('INSERT INTO bot_inference_usage'))).toHaveLength(2);
		const completed = outcome.events.find(event => event.type === 'tick_completed');
		expect(completed?.payload.diagnostics).toBeUndefined();
		expect(outcome.runtimeState.run_liveness_v1).toBeUndefined();
		expect(await runtimeRow(fixture.participant.id)).toMatchObject({ status: 'idle', activeRunId: null });
		const usage = await testEnv.BICKR_D1.prepare('SELECT COUNT(*) AS count FROM bot_inference_usage WHERE bot_id = ?').bind(fixture.participant.id).first<{ count: number }>();
		expect(usage?.count).toBeGreaterThan(0);
	});

	it('retries an overloaded read during setup and completes the visit', async () => {
		const fixture = await visitFixture('read');
		const { outcome, calls } = await recordVisit(fixture.participant.id, [], {
			faults: [{ sql: 'WITH RECURSIVE chain(bot_id, depth)', times: 2, error: overload }],
		});
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'completed' });
		expect(calls.filter(call => call.sql.includes('WITH RECURSIVE chain(bot_id, depth)')).length).toBeGreaterThanOrEqual(3);
	});

	// A read that D1 refuses for overload is Bickr's failure, not the participant's.
	const resourceWindow = () => new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window');
	const commentSnapshot = 'SELECT comment_id AS commentId, thread_id AS threadId FROM comments_index';
	const sharedForums = 'f.personal_bot_id IS NULL AND f.deleted_at IS NULL';

	// Tool results that report a failed call, not a call that the visit's end interrupted.
	function failedToolResults(outcome: Awaited<ReturnType<typeof recordVisit>>['outcome']) {
		return outcome.events.filter(event => event.type === 'tool_result'
			&& (event.payload.result as { ok?: boolean } | undefined)?.ok === false
			&& event.payload.outcome !== 'interrupted' && event.payload.outcome !== 'not_dispatched');
	}

	async function expectTransientToolOverload(botId: string, outcome: Awaited<ReturnType<typeof recordVisit>>['outcome']): Promise<void> {
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'failed', error: serviceBusyMessage });
		expect(outcome.events.at(-1)).toMatchObject({ type: 'tick_failed', payload: expect.objectContaining({ message: serviceBusyMessage }) });
		// The refused reads are not failed tool calls. Like on Stop, each call
		// gets an interrupted or not-started result, so the history stays whole.
		expect(failedToolResults(outcome)).toEqual([]);
		expect(outcome.events.filter(event => event.type === 'tool_result').map(event => event.payload.outcome))
			.toEqual(expect.arrayContaining(['interrupted']));
		expect(outcome.runtimeState.run_failure_streak_v1).toBeUndefined();
		expect(await failureNotifications(botId)).toEqual([]);
	}

	it('ends the visit as temporary when D1 refuses the comment reads of five distinct comments', async () => {
		const fixture = await visitFixture('ovl-cmt');
		const script = [fixture.comments.slice(0, 5).map((comment, index) => ({
			id: `comment-read-${index + 1}`, name: 'read_comment_by_id', args: { commentRef: `c/${comment.id}` },
		}))];
		const { outcome, calls } = await recordVisit(fixture.participant.id, script, {
			faults: [{ sql: commentSnapshot, times: 1_000, error: resourceWindow }],
		});
		await expectTransientToolOverload(fixture.participant.id, outcome);
		// The first refused read ends the visit: four attempts of one read, no more.
		expect(calls.filter(call => call.sql.includes(commentSnapshot))).toHaveLength(4);
	});

	it('ends the visit as temporary when D1 refuses the forum list', async () => {
		const fixture = await visitFixture('ovl-forum');
		const script = [Array.from({ length: 5 }, (_, index) => ({ id: `forum-call-${index + 1}`, name: 'list_accessible_forums', args: {} }))];
		const { outcome } = await recordVisit(fixture.participant.id, script, {
			faults: [{ sql: sharedForums, times: 1_000, error: resourceWindow }],
		});
		await expectTransientToolOverload(fixture.participant.id, outcome);
	});

	it('keeps a real tool failure from the same round when a later read is refused', async () => {
		const fixture = await visitFixture('ovl-mix');
		const script = [[
			{ id: 'missing-thread', name: 'read_thread_by_id', args: { threadRef: 't/thr_missing_for_test' } },
			{ id: 'forum-list', name: 'list_accessible_forums', args: {} },
		]];
		const { outcome } = await recordVisit(fixture.participant.id, script, {
			faults: [{ sql: sharedForums, times: 1_000, error: resourceWindow }],
		});
		expect(outcome.run).toMatchObject({ status: 'failed', error: serviceBusyMessage });
		expect(failedToolResults(outcome).map(event => event.payload.name)).toEqual(['read_thread_by_id']);
		expect(outcome.runtimeState.run_failure_streak_v1).toBeUndefined();
		expect(await failureNotifications(fixture.participant.id)).toEqual([]);
	});

	// Five real failures meet the five-failure rule. A refused read after them,
	// in the same round, must not hide that: both rounds end the same way.
	it.each([
		['with no further call', false],
		['with a refused read after them', true],
	] as const)('ends with the persistent failure after five real failures %s', async (_label, refuseLater) => {
		const fixture = await visitFixture(refuseLater ? 'ovl-five-busy' : 'ovl-five');
		const calls = [
			...Array.from({ length: 5 }, (_, index) => ({ id: `missing-${index + 1}`, name: 'read_thread_by_id', args: { threadRef: `t/thr_missing_${index + 1}` } })),
			...(refuseLater ? [{ id: 'forum-list', name: 'list_accessible_forums', args: {} }] : []),
		];
		const { outcome } = await recordVisit(fixture.participant.id, [calls], {
			faults: refuseLater ? [{ sql: sharedForums, times: 1_000, error: resourceWindow }] : [],
		});
		expect(outcome.run.status, JSON.stringify(outcome.run)).toBe('failed');
		expect(outcome.run.error).toMatch(/consecutive|repeated/i);
		expect(failedToolResults(outcome)).toHaveLength(5);
		expect(outcome.runtimeState.run_failure_streak_v1).toMatchObject({ failures: 1 });
		expect(await failureNotifications(fixture.participant.id)).toHaveLength(1);
	}, 30_000);

	// A successful call resets the consecutive-tool-failure count. A read that
	// D1 refuses after it, in the same round, ends the visit as busy, and the
	// five earlier failures do not make it the participant's failure.
	it('ends as busy when a refused read follows five failed calls and one successful read', async () => {
		const fixture = await visitFixture('ovl-five-ok-busy');
		const calls = [
			...Array.from({ length: 5 }, (_, index) => ({ id: `missing-${index + 1}`, name: 'read_thread_by_id', args: { threadRef: `t/thr_missing_${index + 1}` } })),
			{ id: 'found', name: 'read_thread_by_id', args: { threadRef: `t/${fixture.thread.id}` } },
			{ id: 'forum-list', name: 'list_accessible_forums', args: {} },
		];
		const { outcome } = await recordVisit(fixture.participant.id, [calls], {
			faults: [{ sql: sharedForums, times: 1_000, error: resourceWindow }],
		});
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'failed', error: serviceBusyMessage });
		const results = outcome.events.filter(event => event.type === 'tool_result');
		expect(failedToolResults(outcome)).toHaveLength(5);
		// The successful read, after the five failures, with no failure count.
		expect(results[5]?.payload).toMatchObject({ name: 'read_thread_by_id', args: { threadRef: `t/${fixture.thread.id}` } });
		expect(results[5]?.payload.error).toBeUndefined();
		expect(results[5]?.payload.consecutiveFailures).toBeUndefined();
		// The refused read is interrupted, not a failed call.
		expect(results[6]?.payload).toMatchObject({ name: 'list_accessible_forums', outcome: 'interrupted' });
		const terminal = outcome.events.at(-1)!;
		expect(terminal).toEqual({ type: 'tick_failed', payload: { message: serviceBusyMessage, cause: { kind: 'service_busy' } } });
		expect(outcome.runtimeState.run_failure_streak_v1).toBeUndefined();
		expect(outcome.runtimeState.run_liveness_v1).toBeUndefined();
		expect(await failureNotifications(fixture.participant.id)).toEqual([]);
		expect(await runtimeRow(fixture.participant.id)).toMatchObject({ enabled: 1, activeRunId: null, leaseExpiresAt: null });
	}, 30_000);

	// The forum commits a reply, but both responses are lost. The runtime
	// reuses the first key and ends the visit with the original outcome unknown.
	it('keeps a committed reply whose answer was lost, and ends the visit normally', async () => {
		const fixture = await visitFixture('ovl-lost-reply');
		const replyBody = 'A reply whose answer was lost.';
		const mutations: Array<{ path: string; key: string | null }> = [];
		const script = [
			[{ id: 'call-reply', name: 'reply_to_comment', args: { commentId: fixture.comments[0]!.id, body: replyBody } }],
			[{ id: 'call-inspect', name: 'read_thread_by_id', args: { threadRef: `t/${fixture.thread.id}` } }],
		];
		const { outcome } = await recordVisit(fixture.participant.id, script, {
			forumResponse: async (request, response) => {
				if (request.method === 'GET') return response;
				mutations.push({ path: new URL(request.url).pathname, key: request.headers.get('x-bickr-idempotency-key') });
				expect(response.ok).toBe(true);
				return Response.json({ ok: false, error: 'service_busy_unknown_outcome', message: serviceBusyUnknownOutcomeMessage }, { status: 503 });
			},
		});
		expect(mutations).toHaveLength(2);
		expect(mutations[0]?.key).toBeTruthy();
		expect(mutations[1]).toEqual(mutations[0]);
		const stored = await testEnv.BICKR_D1.prepare('SELECT COUNT(*) AS count FROM comments_index WHERE author_bot_id = ? AND deleted_at IS NULL')
			.bind(fixture.participant.id).first<{ count: number }>();
		expect(stored?.count).toBe(1);
		const reply = outcome.events.find(event => event.type === 'tool_result' && event.payload.name === 'reply_to_comment');
		expect(reply?.payload.outcome, JSON.stringify(reply)).toBe('unknown');
		expect(outcome.events.some(event => event.type === 'tool_call' && event.payload.name === 'read_thread_by_id')).toBe(false);
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'completed' });
		expect(outcome.events.at(-1)).toMatchObject({ type: 'tick_completed' });
		expect(outcome.runtimeState.run_failure_streak_v1).toBeUndefined();
		expect(outcome.runtimeState.run_liveness_v1).toBeUndefined();
		expect(await failureNotifications(fixture.participant.id)).toEqual([]);
		expect(await runtimeRow(fixture.participant.id)).toMatchObject({ enabled: 1, status: 'idle', activeRunId: null, leaseExpiresAt: null });
	}, 30_000);

	// A real failure whose owner notice meets a D1 overload that outlasts the
	// short retries. The notice must survive the release and arrive later.
	const notificationInsert = 'INSERT OR IGNORE INTO human_notifications';
	const brokenLease = () => new Error('D1_ERROR: no such column: lease_expires_at');
	const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;

	async function pendingNotices(botId: string) {
		return runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => ({
			rows: state.storage.sql.exec<{ event_key: string; attempts: number; next_attempt_at: number }>('SELECT event_key, attempts, next_attempt_at FROM pending_owner_notices').toArray(),
			alarm: await state.storage.getAlarm(),
		}));
	}

	async function runAlarm(botId: string): Promise<void> {
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (instance) => {
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
		});
	}

	it('keeps a failure notice through a refusal that lasts the whole overload window and sends it from the alarm', async () => {
		const fixture = await visitFixture('ovl-notice');
		const botId = fixture.participant.id;
		const finishedAt = Date.now();
		const { outcome, calls } = await recordVisit(botId, [], {
			faults: [
				{ sql: leaseRenewal, times: 1_000, error: brokenLease },
				// Every attempt in this visit is refused, as in one 10-second window.
				{ sql: notificationInsert, times: 1_000, error: resourceWindow },
			],
		});
		expect(outcome.run.status).toBe('failed');
		expect(calls.filter(call => call.sql.includes(notificationInsert)).length).toBeGreaterThan(1);
		// The visit is released, and the notice waits in this object's storage.
		expect(outcome.runtimeState.run_liveness_v1).toBeUndefined();
		expect(await runtimeRow(botId)).toMatchObject({ status: 'failed', activeRunId: null });
		expect(await failureNotifications(botId)).toEqual([]);
		const saved = await pendingNotices(botId);
		expect(saved.rows).toEqual([expect.objectContaining({ event_key: `bot_runtime_failed:${botId}:${outcome.run.runId}`, attempts: 1 })]);
		// The retry comes after the overload window, and the alarm is armed for it.
		expect(saved.rows[0]!.next_attempt_at - finishedAt).toBeGreaterThan(10_000);
		expect(saved.alarm).toBe(saved.rows[0]!.next_attempt_at);

		// The window has passed. The alarm delivers the notice once.
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
			state.storage.sql.exec('UPDATE pending_owner_notices SET next_attempt_at = 0');
		});
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toEqual([{ eventKey: `bot_runtime_failed:${botId}:${outcome.run.runId}` }]);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
	// The visit runs the real short retries of the notice, up to 7.5 s.
	}, 30_000);

	/** A failed visit whose failure notice D1 refused, so the notice waits in storage. */
	async function savedFailureNotice(prefix: string) {
		const fixture = await visitFixture(prefix);
		const botId = fixture.participant.id;
		const { outcome } = await recordVisit(botId, [], {
			faults: [
				{ sql: leaseRenewal, times: 1_000, error: brokenLease },
				{ sql: notificationInsert, times: 1_000, error: resourceWindow },
			],
		});
		expect(outcome.run.status).toBe('failed');
		expect((await pendingNotices(botId)).rows).toHaveLength(1);
		return { fixture, botId };
	}

	async function makeDue(botId: string, createdAt?: number) {
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
			state.storage.sql.exec('UPDATE pending_owner_notices SET next_attempt_at = 0');
			if (createdAt !== undefined) state.storage.sql.exec('UPDATE pending_owner_notices SET created_at = ?', createdAt);
		});
	}

	it('holds a saved notice while maintenance is on and sends it once maintenance ends', async () => {
		const { botId } = await savedFailureNotice('ovl-mnt');
		const db = testEnv.BICKR_D1;
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		try {
			const now = new Date().toISOString();
			await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
			await makeDue(botId);
			const before = (await pendingNotices(botId)).rows[0]!;
			await runAlarm(botId);
			// The participant is idle, and the alarm still writes nothing to D1.
			expect(await failureNotifications(botId)).toEqual([]);
			const held = await pendingNotices(botId);
			expect(held.rows).toEqual([expect.objectContaining({ event_key: before.event_key, attempts: before.attempts })]);
			expect(held.rows[0]!.next_attempt_at).toBeGreaterThan(Date.now());
			expect(held.alarm).toBe(held.rows[0]!.next_attempt_at);
		} finally {
			await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior!.enabled, prior!.activated_at, prior!.updated_at).run();
		}
		await makeDue(botId);
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toHaveLength(1);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
	}, 30_000);

	it('retires a saved notice for a participant that deletion tombstoned', async () => {
		const { botId } = await savedFailureNotice('ovl-del');
		// The D1 half of deletion, before the runtime object hears of it.
		await testEnv.BICKR_D1.prepare("UPDATE bots_index SET deleted_at = ?, lifecycle_state = 'deleting' WHERE bot_id = ?").bind(new Date().toISOString(), botId).run();
		await makeDue(botId);
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toEqual([]);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
	}, 30_000);

	it('drops a due notice older than 24 hours without sending it', async () => {
		const { botId } = await savedFailureNotice('ovl-old');
		const log = vi.spyOn(console, 'error');
		await makeDue(botId, Date.now() - 24 * 60 * 60 * 1000 - 60_000);
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toEqual([]);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
		expect(log.mock.calls.some(call => String(call[0]).includes('"reason":"max_age"'))).toBe(true);
	}, 30_000);

	/** Run the alarm with `onDispatch` below the production overload boundary. */
	async function alarmThrough(botId: string, onDispatch: (sqls: string[]) => Promise<Error | void> | Error | void): Promise<void> {
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (instance) => {
			const runtime = instance as unknown as { alarm(): Promise<void>; env: { BICKR_D1: D1Database } & Record<string, unknown> };
			const original = runtime.env;
			runtime.env = { ...original, BICKR_D1: withD1OverloadBoundary(interceptD1(original.BICKR_D1, onDispatch), { sleep: async () => {} }) };
			try { await runtime.alarm(); } finally { runtime.env = original; }
		});
	}

	it('holds a notice whose retry comes after maintenance started, from an idle alarm', async () => {
		const { botId } = await savedFailureNotice('ovl-mnt-retry');
		const db = testEnv.BICKR_D1;
		const prior = await db.prepare('SELECT enabled, activated_at, updated_at FROM maintenance_control WHERE id = 1')
			.first<{ enabled: number; activated_at: string | null; updated_at: string }>();
		await makeDue(botId);
		const before = (await pendingNotices(botId)).rows[0]!;
		const noticeWrites: string[][] = [];
		try {
			// D1 refuses the first insert. The operator starts maintenance before
			// the retry, so the retry is the first write that maintenance can hold.
			await alarmThrough(botId, async (sqls) => {
				if (!sqls.some(sql => sql.includes(notificationInsert))) return;
				noticeWrites.push(sqls);
				if (noticeWrites.length > 1) return;
				const now = new Date().toISOString();
				await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
				throw resourceWindow();
			});
			expect(noticeWrites).toHaveLength(2);
			// The insert and the maintenance check are one batch, one transaction.
			expect(noticeWrites[1]!.some(sql => sql.includes('FROM maintenance_control'))).toBe(true);
			expect(await failureNotifications(botId)).toEqual([]);
			// The key stays, with its attempt count, and the alarm wakes for it later.
			const held = await pendingNotices(botId);
			expect(held.rows).toEqual([expect.objectContaining({ event_key: before.event_key, attempts: before.attempts })]);
			expect(held.rows[0]!.next_attempt_at).toBeGreaterThan(Date.now());
			expect(held.alarm).toBe(held.rows[0]!.next_attempt_at);
		} finally {
			await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
				.bind(prior!.enabled, prior!.activated_at, prior!.updated_at).run();
		}
		await makeDue(botId);
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toHaveLength(1);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
	}, 30_000);

	it('drops a notice whose retry would start after its expiry', async () => {
		const { botId } = await savedFailureNotice('ovl-old-retry');
		const log = vi.spyOn(console, 'error');
		// Due and still valid when the alarm selects it. The margin leaves room
		// for a slow test host before the first attempt.
		const expiresAt = Date.now() + 3_000;
		await makeDue(botId, expiresAt - ownerNoticeMaxAgeMs);
		// The longest first retry wait, about 500 ms, so the retry falls after the
		// expiry when the first attempt ends 150 ms before it.
		vi.spyOn(Math, 'random').mockReturnValue(0.999);
		const noticeWrites: number[] = [];
		await alarmThrough(botId, async (sqls) => {
			if (!sqls.some(sql => sql.includes(notificationInsert))) return;
			noticeWrites.push(Date.now());
			await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - 150 - Date.now())));
			throw resourceWindow();
		});
		// One attempt before the expiry, and no attempt after it.
		expect(noticeWrites).toHaveLength(1);
		expect(await failureNotifications(botId)).toEqual([]);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
		expect(log.mock.calls.some(call => String(call[0]).includes('"reason":"max_age"'))).toBe(true);
	}, 30_000);

	it('adds no second notice when D1 committed the insert but its acknowledgement was lost', async () => {
		const fixture = await visitFixture('ovl-lost');
		const botId = fixture.participant.id;
		const { outcome } = await recordVisit(botId, [], {
			faults: [
				{ sql: leaseRenewal, times: 1_000, error: brokenLease },
				{ sql: notificationInsert, times: 1_000, error: resourceWindow, afterCommit: true },
			],
		});
		expect(outcome.run.status).toBe('failed');
		// D1 has the notice, but the runtime could not know that.
		expect(await failureNotifications(botId)).toHaveLength(1);
		expect((await pendingNotices(botId)).rows).toHaveLength(1);
		await runInDurableObject(namespace.get(namespace.idFromName(botId)), async (_instance, state) => {
			state.storage.sql.exec('UPDATE pending_owner_notices SET next_attempt_at = 0');
		});
		await runAlarm(botId);
		expect(await failureNotifications(botId)).toHaveLength(1);
		expect(await pendingNotices(botId)).toEqual({ rows: [], alarm: null });
	// The visit runs the real short retries of the notice, up to 7.5 s.
	}, 30_000);
});
