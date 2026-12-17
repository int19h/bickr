import { describe, expect, it, vi } from "vitest";
import type { D1DatabaseLike, D1PreparedStatementLike, KVNamespaceLike } from "@bickr/shared/storage";
import { replayThreadMutation, type ThreadMutationPlan } from "./thread-mutations";

function storageWithPlan(plan: ThreadMutationPlan): DurableObjectStorage {
	const values = new Map<string, unknown>([
		["thread-mutation/pending", 1],
		["thread-mutation/pending/0", JSON.stringify(plan)],
	]);
	const storage = {
		get: async (key: string) => values.get(key),
		put: async (key: string, value: unknown) => { values.set(key, value); },
		delete: async (key: string) => values.delete(key),
		transaction: async (callback: (transaction: DurableObjectStorage) => Promise<void>) => callback(storage as unknown as DurableObjectStorage),
	};
	return storage as unknown as DurableObjectStorage;
}

function plan(overrides: Partial<ThreadMutationPlan> = {}): ThreadMutationPlan {
	return {
		id: "plan-1",
		createdAt: Date.now(),
		requestHash: "hash",
		receiptKey: "thread-mutation/receipt/key",
		response: { status: 200, headers: [], body: "{}" },
		thread: null,
		sql: [],
		kv: [],
		humanNotificationEventIds: ["hnt_event"],
		...overrides,
	};
}

function database(order: string[], fail = false): D1DatabaseLike {
	return {
		prepare: () => {
			const statement: D1PreparedStatementLike = {
				bind: () => statement,
				first: async () => null,
				all: async () => ({ success: true, results: [] }),
				run: async () => ({ success: true }),
			};
			return statement;
		},
		batch: async statements => {
			order.push("d1-batch");
			if (fail) throw new Error("injected commit failure");
			return statements.map(() => ({ success: true }));
		},
	};
}

const kv = { put: async () => {}, delete: async () => {} } as unknown as KVNamespaceLike;
const handoff = async () => { throw new Error("Unexpected handoff."); };

describe("thread mutation notification delivery", () => {
	it("starts direct notification delivery only after the content batch commits", async () => {
		const order: string[] = [];
		const committed = vi.fn((eventIds: string[]) => {
			order.push(`notify:${eventIds.join(",")}`);
		});
		await replayThreadMutation(storageWithPlan(plan()), database(order), kv, "coordinator", handoff, committed);
		expect(order).toEqual(["d1-batch", "notify:hnt_event", "d1-batch"]);
		expect(committed).toHaveBeenCalledOnce();
	});

	it("does not start direct delivery when the content batch fails", async () => {
		const order: string[] = [];
		const committed = vi.fn();
		await expect(replayThreadMutation(storageWithPlan(plan()), database(order, true), kv, "coordinator", handoff, committed)).rejects.toThrow("injected commit failure");
		expect(committed).not.toHaveBeenCalled();
		expect(order).toEqual(["d1-batch"]);
	});

	it("lets the receiving thread coordinator schedule a handed-off creation", async () => {
		const order: string[] = [];
		const committed = vi.fn();
		const receivingHandoff = vi.fn(async () => { order.push("handoff-commit"); });
		await replayThreadMutation(storageWithPlan(plan({ handoffThreadId: "thr_new" })), database(order), kv, "coordinator", receivingHandoff, committed);
		expect(receivingHandoff).toHaveBeenCalledOnce();
		expect(committed).not.toHaveBeenCalled();
		expect(order).toEqual(["handoff-commit", "d1-batch"]);
	});
});
