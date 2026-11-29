import { describe, expect, it } from "vitest";
import { isD1RollbackError, isD1UniqueConstraintError } from "./d1-errors";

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

describe("isD1RollbackError", () => {
	it("matches SQLite/D1 rollback errors and leaves transport failures unknown", () => {
		expect(isD1RollbackError(new Error("D1_ERROR: trigger aborted: SQLITE_CONSTRAINT"))).toBe(true);
		expect(isD1RollbackError(Object.assign(new Error("constraint failed"), { code: "ERR_SQLITE_ERROR" }))).toBe(true);
		expect(isD1RollbackError(new Error("connection lost"))).toBe(false);
		expect(isD1RollbackError(new Error("D1_ERROR: network failure"))).toBe(false);
	});
});
