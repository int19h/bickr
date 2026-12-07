import { describe, expect, it } from "vitest";
import {
	D1OverloadError,
	d1OverloadKind,
	d1OverloadErrorMessages,
	d1PreExecutionErrorMessages,
	isD1KnownNonCommitError,
	isD1OverloadError,
	isD1PreExecutionError,
	isD1RollbackError,
	isD1UniqueConstraintError,
	isRefusedOverload,
	isTypedOverloadError,
	ServiceBusyError,
} from "./d1-errors";

describe("isD1UniqueConstraintError", () => {
	it("matches D1 unique constraint failures", () => {
		expect(
			isD1UniqueConstraintError(
				new Error("D1_ERROR: UNIQUE constraint failed: bots_index.home_world_id, bots_index.handle"),
			),
		).toBe(true);
	});

	it("rejects unrelated errors", () => {
		expect(isD1UniqueConstraintError(new Error("D1_ERROR: no such table: bots_index"))).toBe(false);
		expect(isD1UniqueConstraintError("UNIQUE constraint failed: bots_index.handle")).toBe(false);
	});
});

describe("isD1RollbackError and isD1KnownNonCommitError", () => {
	it("matches SQLite/D1 rollback errors and leaves transport failures unknown", () => {
		expect(isD1RollbackError(new Error("D1_ERROR: trigger aborted: SQLITE_CONSTRAINT"))).toBe(true);
		expect(isD1RollbackError(new Error("D1_ERROR: FOREIGN KEY constraint failed"))).toBe(true);
		expect(isD1RollbackError(new Error("connection lost"))).toBe(false);
		expect(isD1RollbackError(new Error("D1_ERROR: network failure"))).toBe(false);
	});

	it("classifies documented D1 pre-execution errors as known non-commits and leaves mid-execution/transport errors unknown", () => {
		expect(d1PreExecutionErrorMessages).toHaveLength(7);
		for (const documented of d1PreExecutionErrorMessages) {
			expect(isD1PreExecutionError(new Error(`D1_ERROR: ${documented}`)), documented).toBe(true);
			expect(isD1KnownNonCommitError(new Error(`D1_ERROR: ${documented}`)), documented).toBe(true);
		}
		expect(
			isD1KnownNonCommitError(
				new Error("D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node."),
			),
		).toBe(true);
		expect(
			isD1KnownNonCommitError(
				new Error("D1 DB is overloaded. Too many requests queued."),
			),
		).toBe(true);
		const wrappedCause = new Error("D1_ERROR", {
			cause: new Error("Cannot resolve D1 DB due to transient issue on remote node."),
		});
		expect(isD1KnownNonCommitError(wrappedCause)).toBe(true);

		const unknownCases = [
			"D1_ERROR: Network connection lost.",
			"D1_ERROR: Replica disconnected from primary.",
			"D1_ERROR: D1 DB reset because its code was updated.",
			"D1_ERROR: Internal error in D1 DB storage caused object to be reset.",
			"D1_ERROR: Can't read from request stream because client disconnected.",
			"D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
			"D1_ERROR: D1 DB's isolate exceeded its memory limit and was reset.",
			"D1_ERROR: D1 DB exceeded its CPU time limit and was reset.",
			"D1_ERROR: D1 query result exceeded the maximum response size limit of 50 MB",
			"D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window",
			"connection lost",
		];
		for (const message of unknownCases) {
			expect(isD1PreExecutionError(new Error(message)), message).toBe(false);
			expect(isD1KnownNonCommitError(new Error(message)), message).toBe(false);
		}
	});
});

describe("isD1OverloadError (10.1, 10.6)", () => {
	it("classifies all three D1 overload messages with and without a final period and across wrapped causes", () => {
		expect(d1OverloadErrorMessages).toHaveLength(3);
		const cases = [
			{
				base: "D1 DB is overloaded. Too many resources consumed within a 10 second window",
				knownNonCommit: false,
			},
			{
				base: "D1 DB is overloaded. Requests queued for too long",
				knownNonCommit: true,
			},
			{
				base: "D1 DB is overloaded. Too many requests queued",
				knownNonCommit: true,
			},
		] as const;

		for (const entry of cases) {
			for (const suffix of ["", "."]) {
				const raw = `D1_ERROR: ${entry.base}${suffix}`;
				const err = new Error(raw);
				expect(isD1OverloadError(err), raw).toBe(true);
				expect(isD1KnownNonCommitError(err), raw).toBe(entry.knownNonCommit);

				const wrappedOnce = new Error("query failed", { cause: err });
				expect(isD1OverloadError(wrappedOnce), `wrappedOnce: ${raw}`).toBe(true);
				expect(isD1KnownNonCommitError(wrappedOnce), `wrappedOnce nonCommit: ${raw}`).toBe(entry.knownNonCommit);

				const wrappedTwice = new Error("outer", { cause: wrappedOnce });
				expect(isD1OverloadError(wrappedTwice), `wrappedTwice: ${raw}`).toBe(true);
			}
		}

		expect(isD1OverloadError(new Error("D1_ERROR: Network connection lost."))).toBe(false);
		expect(isD1OverloadError("D1 DB is overloaded. Too many requests queued.")).toBe(false);
	});
});

describe("d1OverloadKind", () => {
	it("names each documented overload, with or without the final period, and across causes", () => {
		const cases = [
			["D1 DB is overloaded. Requests queued for too long", "queue_timeout"],
			["D1 DB is overloaded. Too many requests queued", "queue_full"],
			["D1 DB is overloaded. Too many resources consumed within a 10 second window", "resource_window"],
		] as const;
		for (const [message, kind] of cases) {
			for (const suffix of ["", "."]) {
				const raw = new Error(`D1_ERROR: ${message}${suffix}`);
				expect(d1OverloadKind(raw), message).toBe(kind);
				expect(d1OverloadKind(new Error("outer", { cause: raw })), message).toBe(kind);
				expect(d1OverloadKind(new D1OverloadError(kind, raw))).toBe(kind);
			}
		}
	});

	it("recognizes nothing else", () => {
		for (const message of [
			...d1PreExecutionErrorMessages,
			"D1_ERROR: Network connection lost.",
			"D1 DB reset because its code was updated.",
			"D1_ERROR: UNIQUE constraint failed: bots_index.handle",
			"LIKE or GLOB pattern too complex",
			"D1 DB is overloaded",
			"Bickr is busy. Try again in a few seconds.",
		]) {
			expect(d1OverloadKind(new Error(message)), message).toBeNull();
		}
		expect(d1OverloadKind("D1 DB is overloaded. Too many requests queued.")).toBeNull();
		expect(d1OverloadKind(null)).toBeNull();
	});

	it("keeps the D1 message and cause on the typed error", () => {
		const raw = new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
		const typed = new D1OverloadError("queue_timeout", raw);
		expect(typed.message).toBe(raw.message);
		expect(typed.cause).toBe(raw);
		expect(isD1KnownNonCommitError(typed)).toBe(true);
	});

	it("decides pre-execution from the overload kind, not from a second text table", () => {
		// The kind alone decides: these causes carry no D1 overload text.
		expect(isD1PreExecutionError(new D1OverloadError("queue_timeout", new Error("refused")))).toBe(true);
		expect(isD1PreExecutionError(new D1OverloadError("queue_full", new Error("refused")))).toBe(true);
		expect(isD1PreExecutionError(new D1OverloadError("resource_window", new Error("refused")))).toBe(false);
		expect(isD1KnownNonCommitError(new Error("outer", { cause: new D1OverloadError("resource_window", new Error("refused")) }))).toBe(false);
	});
});

describe("isTypedOverloadError", () => {
	it("matches the typed errors and not raw D1 text", () => {
		const raw = new Error("D1 DB is overloaded. Too many requests queued.");
		expect(isTypedOverloadError(new D1OverloadError("queue_full", raw))).toBe(true);
		expect(isTypedOverloadError(new Error("outer", { cause: new ServiceBusyError() }))).toBe(true);
		expect(isTypedOverloadError(raw)).toBe(false);
	});
});

describe("isRefusedOverload", () => {
	it("is true only when the overload proves that nothing changed", () => {
		const raw = new Error("refused");
		expect(isRefusedOverload(new D1OverloadError("resource_window", raw, { readOnly: true }))).toBe(true);
		expect(isRefusedOverload(new D1OverloadError("queue_full", raw))).toBe(true);
		expect(isRefusedOverload(new D1OverloadError("queue_timeout", raw))).toBe(true);
		expect(isRefusedOverload(new Error("tool", { cause: new D1OverloadError("resource_window", raw, { readOnly: true }) }))).toBe(true);
		expect(isRefusedOverload(new ServiceBusyError("service_busy"))).toBe(true);
		// A write in the resource window, or a service write, can have committed.
		expect(isRefusedOverload(new D1OverloadError("resource_window", raw))).toBe(false);
		expect(isRefusedOverload(new ServiceBusyError("service_busy_unknown_outcome"))).toBe(false);
		// Raw D1 text is not typed: only the binding boundary knows read from write.
		expect(isRefusedOverload(new Error("D1 DB is overloaded. Requests queued for too long."))).toBe(false);
	});
});
