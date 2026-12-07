import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeOwnerNotice } from '@bickr/shared/social';
import { PendingOwnerNotices, ownerNoticeMaintenanceRetryMs, ownerNoticeMaxAgeMs, ownerNoticeRetryBaseMs, ownerNoticeRetryCapMs, pendingOwnerNoticeSchema } from './pending-owner-notices';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

const participant = { id: 'bot_a', ownerUserId: 'usr_a', handle: 'a', displayName: { text: 'A', lang: 'en' }, homeWorldId: 'wld_a', homeWorldHandle: 'w' } as RuntimeOwnerNotice['participant'];
const failure: RuntimeOwnerNotice = { kind: 'runtime_failure', participant, runId: 'run_1', message: 'boom', now: '2026-12-07T00:00:00.000Z' };
const spotlight: RuntimeOwnerNotice = { kind: 'spotlight_failure', participant, runId: 'run_1', spotlightId: 'spt_1', message: 'boom', now: '2026-12-07T00:00:00.000Z' };

describe('pending owner notices', () => {
	let storage: RuntimeTestStorage;
	let notices: PendingOwnerNotices;
	beforeEach(() => {
		storage = createRuntimeTestStorage();
		storage.database.exec(pendingOwnerNoticeSchema);
		notices = new PendingOwnerNotices(storage);
	});
	afterEach(() => storage.database.close());

	it('keeps one row per event key and returns the saved notice unchanged', () => {
		const keys = notices.save([failure, spotlight], 1_000);
		expect(keys).toEqual(['bot_runtime_failed:bot_a:run_1', 'spotlight_failed:spt_1:bot_a:run_1']);
		notices.save([failure], 2_000);
		// The caller sends a saved notice at once. The alarm comes after the
		// overload window, in case that first attempt never finishes.
		expect(notices.saved(keys, 1_000).map(item => item.notice)).toEqual([failure, spotlight]);
		expect(notices.due(1_000)).toEqual([]);
		expect(notices.nextAttemptAt()).toBe(1_000 + ownerNoticeRetryBaseMs);
		expect(notices.due(1_000 + ownerNoticeRetryBaseMs).map(item => item.eventKey)).toEqual(keys);
		notices.delivered(keys[0]!);
		expect(notices.saved(keys, 1_000)).toHaveLength(1);
	});

	it('retries after the overload window with exponential backoff up to a cap', () => {
		const [key] = notices.save([failure], 0);
		expect(ownerNoticeRetryBaseMs).toBeGreaterThan(10_000);
		const delays: number[] = [];
		let now = 0;
		let [pending] = notices.saved([key!], 0);
		for (let attempt = 0; attempt < 8; attempt += 1) {
			notices.failed(pending!, now);
			const next = notices.nextAttemptAt()!;
			delays.push(next - now);
			expect(notices.due(next - 1)).toEqual([]);
			now = next;
			[pending] = notices.due(now);
		}
		expect(delays).toEqual(delays.map((_, index) => Math.min(ownerNoticeRetryCapMs, ownerNoticeRetryBaseMs * 2 ** index)));
	});

	it('drops a notice with a log once it reaches its maximum age', () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const keys = notices.save([failure], 0);
		const [pending] = notices.saved(keys, 0);
		notices.failed(pending!, ownerNoticeMaxAgeMs);
		expect(notices.nextAttemptAt()).toBeNull();
		expect(log).toHaveBeenCalledWith(expect.stringContaining('owner_notice_dropped'));
		log.mockRestore();
	});

	it('drops an expired notice before any attempt, from the alarm and from an immediate send', () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const [failureKey, spotlightKey] = notices.save([failure, spotlight], 0);
		const late = ownerNoticeMaxAgeMs + 60_000;
		// A due notice older than the maximum age is never returned for sending.
		expect(notices.due(late)).toEqual([]);
		expect(notices.saved([failureKey!, spotlightKey!], late)).toEqual([]);
		expect(notices.nextAttemptAt()).toBeNull();
		expect(log).toHaveBeenCalledWith(expect.stringContaining('"reason":"max_age"'));
		log.mockRestore();
	});

	it('never schedules an attempt after the expiry, after a failure or while maintenance holds it', () => {
		const [key] = notices.save([failure], 0);
		const [pending] = notices.saved([key!], 0);
		// A backoff that would cross the expiry wakes at the expiry instead.
		notices.failed({ ...pending!, attempts: 20 }, ownerNoticeMaxAgeMs - 1_000);
		expect(notices.nextAttemptAt()).toBe(ownerNoticeMaxAgeMs);
		notices.defer([key!], ownerNoticeMaxAgeMs + ownerNoticeMaintenanceRetryMs);
		expect(notices.nextAttemptAt()).toBe(ownerNoticeMaxAgeMs);
		// A deferral keeps the attempt count.
		notices.defer([key!], 5_000);
		expect(notices.saved([key!], 5_000)[0]).toMatchObject({ attempts: 1 });
	});
});
