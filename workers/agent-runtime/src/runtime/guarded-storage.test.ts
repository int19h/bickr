import { describe, expect, it } from 'vitest';
import { withD1OverloadBoundary } from '@bickr/shared/d1-boundary';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import type { D1DatabaseLike } from '@bickr/shared/storage';
import { TickStoppedError } from '../errors';
import { guardRuntimeD1 } from './guarded-storage';

const overload = 'D1 DB is overloaded. Requests queued for too long.';

/** A raw binding that refuses the first `refusals` physical calls with an overload. */
function refusingBinding(refusals: number) {
	const dispatches: string[] = [];
	let calls = 0;
	const respond = async <T>(sql: string, value: T): Promise<T> => {
		dispatches.push(sql);
		calls += 1;
		if (calls <= refusals) throw new Error(overload);
		return value;
	};
	const statement = (sql: string) => ({
		bind: () => statement(sql),
		first: () => respond(sql, { ok: 1 }),
		all: () => respond(sql, { results: [], success: true, meta: {} }),
		run: () => respond(sql, { results: [], success: true, meta: { changes: 1 } }),
		sql,
	});
	const db = {
		prepare: (sql: string) => statement(sql),
		batch: (statements: { sql: string }[]) => respond(`BATCH ${statements.map(item => item.sql).join('; ')}`, statements.map(() => ({ results: [], success: true, meta: {} }))),
	};
	return { db: db as unknown as D1Database, dispatches };
}

describe('guardRuntimeD1 over the overload boundary', () => {
	it('runs the guard before each retry, so Stop during backoff prevents the second attempt', async () => {
		const { db, dispatches } = refusingBinding(1);
		let stopped = false;
		const guardCalls: boolean[] = [];
		const boundary = withD1OverloadBoundary(db, { sleep: async () => { stopped = true; }, random: () => 0 });
		const guarded = guardRuntimeD1(boundary as unknown as D1DatabaseLike, () => {
			guardCalls.push(stopped);
			if (stopped) throw new TickStoppedError();
		});
		await expect(guarded.prepare('SELECT 1').first()).rejects.toBeInstanceOf(TickStoppedError);
		expect(dispatches).toEqual(['SELECT 1']);
		expect(guardCalls).toEqual([false, true]);
	});

	it('guards each attempt of a read-only batch', async () => {
		const { db, dispatches } = refusingBinding(1);
		let stopped = false;
		const boundary = withD1OverloadBoundary(db, { sleep: async () => { stopped = true; }, random: () => 0 });
		const guarded = guardRuntimeD1(boundary as unknown as D1DatabaseLike, () => { if (stopped) throw new TickStoppedError(); });
		await expect(guarded.batch([guarded.prepare('SELECT 1'), guarded.prepare('SELECT 2')])).rejects.toBeInstanceOf(TickStoppedError);
		expect(dispatches).toEqual(['BATCH SELECT 1; SELECT 2']);
	});

	it('ends the retry wait on cancellation and sends no further attempt', async () => {
		const { db, dispatches } = refusingBinding(1);
		const controller = new AbortController();
		const reason = new TickStoppedError();
		// Production sleep: a long delay that only the abort can end.
		const boundary = withD1OverloadBoundary(db, { random: () => 0.999 });
		const guarded = guardRuntimeD1(boundary as unknown as D1DatabaseLike, () => {}, controller.signal);
		const read = guarded.prepare('SELECT 1').first();
		setTimeout(() => controller.abort(reason), 5);
		const started = Date.now();
		await expect(read).rejects.toBe(reason);
		expect(Date.now() - started).toBeLessThan(150);
		expect(dispatches).toEqual(['SELECT 1']);
	});

	it('still retries a read when nothing stops it, and never replays a write', async () => {
		const read = refusingBinding(1);
		const readGuard: number[] = [];
		const readDb = guardRuntimeD1(withD1OverloadBoundary(read.db, { sleep: async () => {}, random: () => 0 }) as unknown as D1DatabaseLike, () => { readGuard.push(1); });
		await expect(readDb.prepare('SELECT 1').first()).resolves.toEqual({ ok: 1 });
		expect(read.dispatches).toHaveLength(2);
		expect(readGuard).toHaveLength(2);

		const write = refusingBinding(1);
		const writeDb = guardRuntimeD1(withD1OverloadBoundary(write.db, { sleep: async () => {}, random: () => 0 }) as unknown as D1DatabaseLike, () => {});
		await expect(writeDb.prepare('UPDATE t SET a = 1').run()).rejects.toBeInstanceOf(D1OverloadError);
		expect(write.dispatches).toHaveLength(1);
	});
});
