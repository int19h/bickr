import { describe, expect, it, vi } from "vitest";
import type { D1DatabaseLike, D1PreparedStatementLike, KVNamespaceLike } from "@bickr/shared/storage";
import { replayThreadMutation, type ThreadMutationPlan } from "./thread-mutations";

function storageWithPlan(plan: ThreadMutationPlan, order: string[] = []): DurableObjectStorage {
	const values = new Map<string, unknown>([
		["thread-mutation/pending", 1],
		["thread-mutation/pending/0", JSON.stringify(plan)],
	]);
	const storage = {
		get: async (key: string) => values.get(key),
		put: async (key: string, value: unknown) => { values.set(key, value); },
		delete: async (key: string) => values.delete(key),
		transaction: async (callback: (transaction: DurableObjectStorage) => Promise<void>) => {
			const result = await callback(storage as unknown as DurableObjectStorage);
			order.push("pending-delete");
			return result;
		},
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

function database(order: string[], options: { failAt?: number; uniqueReceipt?: boolean } = {}): D1DatabaseLike {
	let batches = 0;
	return {
		prepare: () => {
			const statement: D1PreparedStatementLike = {
				bind: () => statement,
				first: async <T>() => (options.uniqueReceipt ? { planId: "plan-1" } : null) as T | null,
				all: async () => ({ success: true, results: [] }),
				run: async () => ({ success: true }),
			};
			return statement;
		},
		batch: async statements => {
			batches += 1;
			order.push("d1-batch");
			if (options.failAt === batches) throw new Error("injected commit failure");
			if (options.uniqueReceipt && batches === 1) throw new Error("D1_ERROR: UNIQUE constraint failed: thread_projection_receipts.plan_id");
			return statements.map(() => ({ success: true }));
		},
	};
}

const kv = { put: async () => {}, delete: async () => {} } as unknown as KVNamespaceLike;
const handoff = async () => { throw new Error("Unexpected handoff."); };

describe("thread mutation notification delivery", () => {
	it("starts direct notification delivery only after pending deletion and D1 cleanup", async () => {
		const order: string[] = [];
		const firstRead = new Promise<void>(() => {});
		const committed = vi.fn((eventIds: string[]) => {
			void firstRead;
			order.push(`notify:${eventIds.join(",")}`);
		});
		await replayThreadMutation(storageWithPlan(plan(), order), database(order), kv, "coordinator", handoff, committed);
		expect(order).toEqual(["d1-batch", "pending-delete", "d1-batch", "notify:hnt_event"]);
		expect(committed).toHaveBeenCalledOnce();
	});

	it("does not start direct delivery when the content batch fails", async () => {
		const order: string[] = [];
		const committed = vi.fn();
		await expect(replayThreadMutation(storageWithPlan(plan()), database(order, { failAt: 1 }), kv, "coordinator", handoff, committed)).rejects.toThrow("injected commit failure");
		expect(committed).not.toHaveBeenCalled();
		expect(order).toEqual(["d1-batch"]);
	});

	it("starts delivery after cleanup on a receipt-confirmed replay", async () => {
		const order: string[] = [];
		const firstRead = new Promise<void>(() => {});
		const committed = vi.fn((eventIds: string[]) => {
			void firstRead;
			order.push(`notify:${eventIds.join(",")}`);
		});
		await replayThreadMutation(storageWithPlan(plan(), order), database(order, { uniqueReceipt: true }), kv, "coordinator", handoff, committed);
		expect(order).toEqual(["d1-batch", "pending-delete", "d1-batch", "notify:hnt_event"]);
		expect(committed).toHaveBeenCalledOnce();
	});

	it("does not start delivery when cleanup fails", async () => {
		const order: string[] = [];
		const committed = vi.fn();
		await expect(replayThreadMutation(storageWithPlan(plan(), order), database(order, { failAt: 2 }), kv, "coordinator", handoff, committed)).rejects.toThrow("injected commit failure");
		expect(committed).not.toHaveBeenCalled();
		expect(order).toEqual(["d1-batch", "pending-delete", "d1-batch"]);
	});

	it("keeps handoff delivery on the sender after its own cleanup", async () => {
		const order: string[] = [];
		const committed = vi.fn((eventIds: string[]) => { order.push(`notify:${eventIds.join(",")}`); });
		const receivingHandoff = vi.fn(async (_threadId: string, _plan: ThreadMutationPlan) => { order.push("handoff-commit"); });
		await replayThreadMutation(storageWithPlan(plan({ handoffThreadId: "thr_new" }), order), database(order), kv, "coordinator", receivingHandoff, committed);
		expect(receivingHandoff).toHaveBeenCalledOnce();
		expect(receivingHandoff.mock.calls[0]?.[1]?.humanNotificationEventIds).toBeUndefined();
		expect(committed).toHaveBeenCalledOnce();
		expect(order).toEqual(["handoff-commit", "pending-delete", "d1-batch", "notify:hnt_event"]);
	});
});
