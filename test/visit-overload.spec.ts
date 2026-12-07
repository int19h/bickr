import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceBusyMessage } from '@bickr/shared/d1-errors';
import { d1OverloadMessage, recordVisit, visitFixture } from './helpers/visit-recorder';
import { testEnv } from './helpers/index-harness';

afterEach(() => vi.restoreAllMocks());

const overload = () => new Error(d1OverloadMessage);
const leaseRenewal = 'UPDATE bot_runtime_index SET lease_expires_at = ?';

async function runtimeRow(botId: string) {
	return testEnv.BICKR_D1.prepare('SELECT enabled, status, active_run_id AS activeRunId, next_due_at AS nextDueAt, last_error AS lastError FROM bot_runtime_index WHERE bot_id = ?')
		.bind(botId).first<{ enabled: number; status: string; activeRunId: string | null; nextDueAt: string | null; lastError: string | null }>();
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
});
