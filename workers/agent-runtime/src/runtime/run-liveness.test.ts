import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeTestStorage } from './sqlite-test-helper';
import { RunLiveness, boundedCleanup, cleanupTimeoutMs, idempotentCleanup, isRunProgressEvent, proposedRunNextDueAt, runInactivityMs, waitUnlessStopped } from './run-liveness';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { RuntimeOperationTimeoutError, TickStoppedError } from '../errors';

afterEach(() => vi.useRealTimers());

describe('durable run journal and cleanup bounds', () => {
	it('persists progress and terminal intent across instances and retires only its own row', async () => {
		const storage = { ...createRuntimeTestStorage(), setAlarm: vi.fn(async () => {}) };
		const first = new RunLiveness(storage);
		await first.begin({ botId: 'bot', runId: 'old', trigger: 'spotlight', intervalMs: 10, claimToken: null, failureIdentity: { participantRevision: 1 } }, 100);
		expect(storage.setAlarm).toHaveBeenCalledWith(100 + runInactivityMs);
		first.progress('injection', 1000);
		expect(first.read()).toMatchObject({ lastProgressAt: 100 });
		first.progress('old', 200);
		const rebuilt = new RunLiveness(storage);
		expect(rebuilt.read()).toMatchObject({ lastProgressAt: 200 });
		expect(rebuilt.finish('old', 'tick_failed', 'failure', { now: 300 })).toMatchObject({ kind: 'finalizing', message: 'failure', nextDueAt: null });
		first.progress('old', 400);
		expect(rebuilt.read()).toMatchObject({ kind: 'finalizing' });
		await rebuilt.begin({ botId: 'bot', runId: 'new', trigger: 'cron', intervalMs: 10, claimToken: null, failureIdentity: { participantRevision: 1 } }, 500);
		first.clear('old');
		expect(rebuilt.read()).toMatchObject({ runId: 'new' });
		storage.database.close();
	});
	it('bounds a hung cleanup independently of an aborted run and ignores late completion', async () => {
		vi.useFakeTimers();
		let finish!: () => void;
		const cleanup = boundedCleanup('export', () => new Promise<void>((resolve) => { finish = resolve; }));
		const observed = cleanup.catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(cleanupTimeoutMs);
		expect(await observed).toBeInstanceOf(RuntimeOperationTimeoutError);
		finish();
		await Promise.resolve();
		expect(await observed).toMatchObject({ kind: 'runtime_operation_timeout', operation: 'export' });
	});

	it('keeps an observed cleanup timeout when cancellation resolves the work', async () => {
		vi.useFakeTimers();
		const observed = boundedCleanup('export', signal => new Promise(resolve =>
			signal.addEventListener('abort', () => resolve('late completion'), { once: true }),
		)).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(cleanupTimeoutMs);
		expect(await observed).toBeInstanceOf(RuntimeOperationTimeoutError);
	});
	it('retries an idempotent cleanup after one overload and stops at the cleanup deadline', async () => {
		vi.useFakeTimers();
		let attempts = 0;
		const cleanup = idempotentCleanup('release', async () => {
			attempts += 1;
			if (attempts === 1) throw new D1OverloadError('queue_full', new Error('D1 DB is overloaded. Too many requests queued.'));
			return 'released';
		});
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await cleanup).toBe('released');
		expect(attempts).toBe(2);

		const hopeless = idempotentCleanup('release', async () => {
			throw new D1OverloadError('queue_full', new Error('D1 DB is overloaded. Too many requests queued.'));
		}).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(cleanupTimeoutMs);
		expect(await hopeless).toBeInstanceOf(Error);
	});

	it('ends a start-spread wait as soon as the run stops', async () => {
		vi.useFakeTimers();
		const stop = new AbortController();
		const waiting = waitUnlessStopped(20_000, stop.signal).catch((error: unknown) => error);
		await vi.advanceTimersByTimeAsync(1_000);
		stop.abort();
		expect(await waiting).toBeInstanceOf(TickStoppedError);
		const done = new AbortController();
		const finished = waitUnlessStopped(10, done.signal);
		await vi.advanceTimersByTimeAsync(10);
		await expect(finished).resolves.toBeUndefined();
	});

	it('uses an explicit progress allowlist', () => {
		for (const type of ['tool_result', 'tool_call', 'provider_request', 'compaction'] as const) expect(isRunProgressEvent(type)).toBe(true);
		for (const type of ['thought_injected', 'provider_retry', 'provider_token_estimate', 'provider_history_repaired', 'tick_stop_requested'] as const) expect(isRunProgressEvent(type)).toBe(false);
	});
});

const minute = 60_000;
const day = 24 * 60 * minute;
const originalIdentity = { participantRevision: 7, fixedConfiguration: { id: 'bot-configuration', revision: 3 } };

function streakFixture() {
	const storage = { ...createRuntimeTestStorage(), setAlarm: vi.fn(async () => {}) };
	let journal = new RunLiveness(storage);
	let count = 0;
	const active = { botId: 'bot', trigger: 'manual' as const, intervalMs: day, claimToken: null };
	return {
		storage,
		active,
		journal: () => journal,
		restart() { journal = new RunLiveness(storage); },
		readState() {
			const row = storage.database.prepare("SELECT value_json FROM runtime_state WHERE key = 'run_failure_streak_v1'").get();
			return row ? JSON.parse(String(row.value_json)) : undefined;
		},
		async admit(identity = originalIdentity, trigger: 'manual' | 'spotlight' = 'manual') {
			const runId = String(++count);
			await journal.begin({ ...active, runId, trigger, failureIdentity: identity }, 0);
			return runId;
		},
		finish(runId: string, terminal: 'tick_completed' | 'tick_failed' | 'tick_stopped' = 'tick_failed', now = 1_000, transient = false) {
			return storage.transactionSync(() => journal.finish(runId, terminal, null, { now, ...(transient ? { transient } : {}) }));
		},
		close() { storage.database.close(); },
	};
}

describe('repeated failed visits', () => {
	it('backs off for 5, 10 and 20 minutes and restores the normal interval on success', async () => {
		const f = streakFixture();
		try {
			expect(f.readState()).toBeUndefined();
			for (const minutes of [5, 10, 20]) {
				expect(f.finish(await f.admit())).toMatchObject({ nextDueAt: new Date(1_000 + minutes * minute).toISOString() });
			}
			expect(f.readState()).toEqual({ identity: originalIdentity, failures: 3 });
			expect(f.finish(await f.admit(), 'tick_completed')).toMatchObject({ nextDueAt: new Date(1_000 + day).toISOString() });
			expect(f.readState()).toBeUndefined();
			expect(f.finish(await f.admit())).toMatchObject({ nextDueAt: new Date(1_000 + 5 * minute).toISOString() });
		} finally { f.close(); }
	});

	it.each([
		[30_000, [5, 5, 5]],
		[5 * minute, [5, 5, 5]],
		[12 * minute, [5, 10, 12]],
		[7 * day, [5, 10, 20, 40, 80, 160, 320, 640, 1280, 1440, 1440]],
	] as const)('caps the failed due time for a %i ms interval', (interval, delays) => {
		expect(delays.map((_, index) => proposedRunNextDueAt('manual', 'failed', interval, 0, index + 1)))
			.toEqual(delays.map(delay => new Date(delay * minute).toISOString()));
		expect(proposedRunNextDueAt('manual', 'failed', interval, 0, 2_000))
			.toBe(new Date(delays.at(-1)! * minute).toISOString());
	});

	it.each(['before edit', 'after edit'] as const)('uses admitted identity after a restart %s', async restart => {
		const f = streakFixture();
		try {
			f.finish(await f.admit());
			const pending = await f.admit();
			if (restart === 'before edit') f.restart();
			const revised = { ...originalIdentity, participantRevision: 8 };
			if (restart === 'after edit') f.restart();
			expect(f.finish(pending)).toMatchObject({ nextDueAt: new Date(1_000 + 10 * minute).toISOString() });
			expect(f.readState()).toEqual({ identity: originalIdentity, failures: 2 });
			expect(f.finish(await f.admit(revised))).toMatchObject({ nextDueAt: new Date(1_000 + 5 * minute).toISOString() });
			expect(f.readState()).toEqual({ identity: revised, failures: 1 });
		} finally { f.close(); }
	});

	it('leaves the streak unchanged and retries after the base delay when only storage was overloaded', async () => {
		const f = streakFixture();
		try {
			f.finish(await f.admit());
			f.finish(await f.admit());
			expect(f.readState()).toEqual({ identity: originalIdentity, failures: 2 });
			expect(f.finish(await f.admit(), 'tick_failed', 1_000, true)).toMatchObject({ status: 'failed', nextDueAt: new Date(1_000 + 5 * minute).toISOString() });
			expect(f.readState()).toEqual({ identity: originalIdentity, failures: 2 });
			expect(f.finish(await f.admit())).toMatchObject({ nextDueAt: new Date(1_000 + 20 * minute).toISOString() });
		} finally { f.close(); }
	});

	it('keeps the standing Spotlight schedule and leaves the streak unchanged on Stop', async () => {
		const f = streakFixture();
		try {
			f.finish(await f.admit());
			expect(f.finish(await f.admit(originalIdentity, 'spotlight'))).toMatchObject({ nextDueAt: null });
			f.finish(await f.admit({ ...originalIdentity, participantRevision: 8 }), 'tick_stopped');
			expect(f.readState()).toEqual({ identity: originalIdentity, failures: 2 });
			expect(f.finish(await f.admit())).toMatchObject({ nextDueAt: new Date(1_000 + 20 * minute).toISOString() });
		} finally { f.close(); }
	});

	it('replays the due time and failure count after restart or repeated finalization', async () => {
		const f = streakFixture();
		try {
			f.finish(await f.admit());
			const runId = await f.admit();
			const settled = f.finish(runId);
			f.restart();
			expect(f.finish(runId, 'tick_failed', 4_000)).toEqual(settled);
			expect(f.finish(runId, 'tick_failed', 8_000)).toEqual(settled);
			expect(f.readState()?.failures).toBe(2);
			expect(settled).toMatchObject({ nextDueAt: new Date(1_000 + 10 * minute).toISOString() });
		} finally { f.close(); }
	});

	it('replays prior-version active and finalizing journals and starts fresh after history reset', async () => {
		const f = streakFixture();
		try {
			f.finish(await f.admit());
			f.journal().write({ ...f.active, runId: 'legacy', kind: 'active', lastProgressAt: 0 });
			expect(f.finish('legacy')).toMatchObject({ nextDueAt: new Date(1_000 + 5 * minute).toISOString() });
			expect(f.readState()?.failures).toBe(1);
			const legacyFinal = {
				...f.active, runId: 'legacy', kind: 'finalizing', status: 'failed', terminalType: 'tick_failed',
				nextDueAt: '2026-12-04T12:00:00.000Z', finishedAt: '2026-12-04T11:55:00.000Z', message: 'failure',
				pause: { ownerUserId: 'owner', revision: 1 },
			} as const;
			f.journal().write(legacyFinal);
			f.restart();
			expect(f.finish('legacy')).toEqual(legacyFinal);
			expect(f.readState()?.failures).toBe(1);
			f.storage.sql.exec('DELETE FROM runtime_state');
			expect(f.finish(await f.admit())).toMatchObject({ nextDueAt: new Date(1_000 + 5 * minute).toISOString() });
			expect(f.readState()?.failures).toBe(1);
		} finally { f.close(); }
	});
});
