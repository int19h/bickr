import { describe, expect, it } from "vitest";
import { d1OverloadReadRetry, isReadOnlySql, retryIdempotentD1Write, withD1OverloadBoundary } from "./d1-boundary";
import { D1OverloadError } from "./d1-errors";

const overload = () => new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");

/** A fake binding whose every dispatch runs `outcome` with the SQL. */
function fakeD1(outcome: (sql: string) => unknown) {
	const calls: string[] = [];
	const statement = (sql: string) => {
		const dispatch = async () => {
			calls.push(sql);
			const result = outcome(sql);
			if (result instanceof Error) throw result;
			return result;
		};
		return { bind: () => statement(sql), first: dispatch, all: dispatch, run: dispatch, raw: dispatch, sql };
	};
	const db = {
		prepare: (sql: string) => statement(sql),
		batch: async (statements: Array<{ sql: string }>) => {
			calls.push(`BATCH ${statements.map((entry) => entry.sql).join("; ")}`);
			const result = outcome(statements[0]!.sql);
			if (result instanceof Error) throw result;
			return [result];
		},
	};
	return { db: db as unknown as D1Database, calls };
}

const noWait = { sleep: async () => {}, random: () => 0.5 };

describe("withD1OverloadBoundary", () => {
	it("retries an overloaded read and returns its result", async () => {
		let failures = 2;
		const { db, calls } = fakeD1(() => (failures-- > 0 ? overload() : { value: 1 }));
		const delays: number[] = [];
		const bounded = withD1OverloadBoundary(db, { sleep: async (ms) => { delays.push(ms); }, random: () => 0.5 });
		await expect(bounded.prepare("SELECT value FROM t WHERE id = ?").bind(1).first()).resolves.toEqual({ value: 1 });
		expect(calls).toHaveLength(3);
		// Full jitter: half of 200 ms, then half of 400 ms.
		expect(delays).toEqual([100, 200]);
	});

	it("gives up on a read after the bounded retries with a typed error", async () => {
		const { db, calls } = fakeD1(() => overload());
		const bounded = withD1OverloadBoundary(db, noWait);
		const error = await bounded.prepare("WITH x AS (SELECT 1) SELECT * FROM x").all().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(D1OverloadError);
		expect((error as D1OverloadError).kind).toBe("queue_timeout");
		expect((error as D1OverloadError).readOnly).toBe(true);
		expect(calls).toHaveLength(d1OverloadReadRetry.retries + 1);
	});

	it("never retries a write, and types its overload", async () => {
		const { db, calls } = fakeD1(() => overload());
		const bounded = withD1OverloadBoundary(db, noWait);
		const error = await bounded.prepare("UPDATE t SET value = 1").run().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(D1OverloadError);
		expect((error as D1OverloadError).readOnly).toBe(false);
		expect(calls).toHaveLength(1);
	});

	it("retries a batch only when every statement is a read", async () => {
		let failures = 1;
		const reads = fakeD1(() => (failures-- > 0 ? overload() : { results: [] }));
		const boundedReads = withD1OverloadBoundary(reads.db, noWait);
		await boundedReads.batch([boundedReads.prepare("SELECT 1"), boundedReads.prepare("SELECT 2")]);
		expect(reads.calls).toHaveLength(2);

		const mixed = fakeD1(() => overload());
		const boundedMixed = withD1OverloadBoundary(mixed.db, noWait);
		await expect(boundedMixed.batch([boundedMixed.prepare("SELECT 1"), boundedMixed.prepare("DELETE FROM t")])).rejects.toBeInstanceOf(D1OverloadError);
		expect(mixed.calls).toHaveLength(1);
	});

	it("passes other errors through unchanged", async () => {
		const failure = new Error("D1_ERROR: UNIQUE constraint failed: t.id");
		const { db, calls } = fakeD1(() => failure);
		const bounded = withD1OverloadBoundary(db, noWait);
		await expect(bounded.prepare("SELECT 1").first()).rejects.toBe(failure);
		expect(calls).toHaveLength(1);
	});
});

describe("isReadOnlySql", () => {
	it("accepts SELECT and data-free WITH, and nothing that writes", () => {
		expect(isReadOnlySql("  SELECT updated_at FROM t")).toBe(true);
		expect(isReadOnlySql("-- note\nWITH RECURSIVE c(x) AS (SELECT 1) SELECT x FROM c")).toBe(true);
		expect(isReadOnlySql("WITH x AS (SELECT 1) UPDATE t SET a = 1")).toBe(false);
		expect(isReadOnlySql("INSERT INTO t VALUES (1)")).toBe(false);
		expect(isReadOnlySql("UPDATE t SET a = 1 RETURNING a")).toBe(false);
		expect(isReadOnlySql("DELETE FROM t")).toBe(false);
	});
});

describe("retryIdempotentD1Write", () => {
	it("retries a typed overload until the write succeeds", async () => {
		let failures = 1;
		const result = await retryIdempotentD1Write(async () => {
			if (failures-- > 0) throw new D1OverloadError("resource_window", overload());
			return "done";
		}, new AbortController().signal, noWait);
		expect(result).toBe("done");
	});

	it("does not retry other errors, raw D1 text, or after the deadline", async () => {
		let calls = 0;
		const other = new Error("boom");
		await expect(retryIdempotentD1Write(async () => { calls += 1; throw other; }, new AbortController().signal, noWait)).rejects.toBe(other);
		expect(calls).toBe(1);

		calls = 0;
		await expect(retryIdempotentD1Write(async () => { calls += 1; throw overload(); }, new AbortController().signal, noWait)).rejects.toThrow("overloaded");
		expect(calls).toBe(1);

		calls = 0;
		const deadline = new AbortController();
		deadline.abort();
		await expect(retryIdempotentD1Write(async () => { calls += 1; throw new D1OverloadError("queue_full", overload()); }, deadline.signal, noWait)).rejects.toBeInstanceOf(D1OverloadError);
		expect(calls).toBe(1);
	});
});
