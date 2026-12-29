import { beforeEach, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { bootstrapNotificationId, pruneExpiredNotifications } from "@bickr/shared/social";
import { kvKeys, type D1DatabaseLike, type KVNamespaceLike } from "@bickr/shared/storage";
import { resetD1Schema } from "./helpers/d1-schema";

const now = "2026-10-02T00:00:00.000Z";
const old = "2026-09-01T00:00:00.000Z";
const deletedAt = "2026-10-01T00:00:00.000Z";
const cursorKey = kvKeys.notificationTombstonedBotSweepCursor;
const db = env.BICKR_D1;

beforeEach(async () => { await resetD1Schema(db); });

function recordingKv() {
	const values = new Map<string, string>();
	return {
		values,
		get: vi.fn<KVNamespaceLike["get"]>(async (key) => JSON.parse(values.get(key) ?? "null")),
		put: vi.fn<KVNamespaceLike["put"]>(async (key, value) => { values.set(key, value); }),
		delete: vi.fn<KVNamespaceLike["delete"]>(async (key) => { values.delete(key); }),
	};
}

async function insertTombstonedBots(botIds: string[]): Promise<void> {
	await db.batch(botIds.flatMap((botId) => [
		db.prepare(`INSERT INTO entity_lifecycle_identity_claims
			(key_kind,key_scope,key_value,entity_kind,entity_id,owner_user_id,claim_state,created_at,updated_at)
			VALUES ('bot_handle','wld_retention',?,'bot',?,'usr_retention','active',?,?)`).bind(botId, botId, old, old),
		db.prepare(`INSERT INTO bots_index
			(bot_id,home_world_id,home_world_handle,handle,display_name,owner_user_id,short_bio,created_at,updated_at,deleted_at)
			VALUES (?,'wld_retention','retention',?,'Gone','usr_retention','',?,?,?)`).bind(botId, botId, old, now, deletedAt),
	]));
}

function insertNotification(id: string, botId: string, createdAt = now, status = "pending") {
	return db.prepare(`INSERT INTO notifications
		(notification_id,world_id,bot_id,type,status,message,created_at)
		VALUES (?, 'wld_retention', ?, 'reply', ?, 'fixture', ?)`).bind(id, botId, status, createdAt);
}

const pruneOptions = { now, maxRowsPerRun: 10, sourceSweep: { maxRowsPerRun: 0 } };

it("gives expired pending rows the full budget before tombstone work and reports remaining age", async () => {
	const kv = recordingKv();
	await insertTombstonedBots(["bot_gone"]);
	await db.batch([
		...["a", "b", "c"].map((id) => insertNotification(id, "bot_live", old)),
		...["x", "y"].map((id) => insertNotification(id, "bot_gone")),
	]);
	const options = { ...pruneOptions, maxRowsPerRun: 2, orphanMaxRowsPerRun: 2 };
	const first = await pruneExpiredNotifications(kv, db, options);
	expect(first).toMatchObject({ selectedRows: 2, deletedRows: 2, orphanedBotRows: 0, oldestExpiredPendingAt: old, budgetExhausted: true });
	expect((await db.prepare("SELECT notification_id FROM notifications ORDER BY notification_id").all()).results).toEqual([
		{ notification_id: "c" }, { notification_id: "x" }, { notification_id: "y" },
	]);
	const second = await pruneExpiredNotifications(kv, db, options);
	expect(second).toMatchObject({ deletedRows: 2, orphanedBotRows: 1, oldestExpiredPendingAt: null, tombstonedBotsSwept: 0 });
	expect(kv.delete.mock.calls.map(([key]) => key)).toEqual([
		...["a", "b", "c"].map((id) => kvKeys.notification("bot_live", id)),
		kvKeys.notification("bot_gone", "x"),
	]);
	expect(kv.put).not.toHaveBeenCalled();

	// Even using exactly the last row slot defers the bootstrap delete.
	const exact = await pruneExpiredNotifications(kv, db, { ...options, maxRowsPerRun: 1 });
	expect(exact).toMatchObject({ orphanedBotRows: 1, tombstonedBotsSwept: 0, budgetExhausted: true });
	expect(kv.delete).toHaveBeenLastCalledWith(kvKeys.notification("bot_gone", "y"));
	expect(kv.put).not.toHaveBeenCalled();

	kv.delete.mockClear();
	expect(await pruneExpiredNotifications(kv, db, options)).toMatchObject({ orphanedBotRows: 0, tombstonedBotsSwept: 1 });
	expect(kv.delete.mock.calls).toEqual([[kvKeys.notification("bot_gone", await bootstrapNotificationId("bot_gone"))]]);
	expect(kv.put).toHaveBeenCalledTimes(1);
	expect(await kv.get(cursorKey)).toEqual({ botId: "bot_gone", deletedAt });
});

it.each(["notification row", "bootstrap key", "row budget"] as const)(
	"checkpoints only the completed pages when stopped by %s",
	async (stop) => {
		const kv = recordingKv();
		const bots = Array.from({ length: 101 }, (_, index) => `bot_${String(index).padStart(3, "0")}`);
		await insertTombstonedBots(bots.slice(0, 50));
		await insertTombstonedBots(bots.slice(50, 100));
		const botId = bots[100]!;
		await insertTombstonedBots([botId]);
		await db.batch([
			insertNotification("row", botId),
			insertNotification("retired", "bot_live", now, "archived"),
		]);
		const rowKey = kvKeys.notification(botId, "row");
		const bootstrapKey = kvKeys.notification(botId, await bootstrapNotificationId(botId));
		const removed = kv.delete.getMockImplementation()!;
		kv.delete.mockImplementation(async (key) => {
			if ((stop === "notification row" && key === rowKey) || (stop === "bootstrap key" && key === bootstrapKey)) {
				throw new Error("Scripted KV delete failure");
			}
			await removed(key);
		});

		const first = await pruneExpiredNotifications(kv, db, { ...pruneOptions, orphanMaxRowsPerRun: stop === "row budget" ? 1 : 10 });
		expect(first).toMatchObject({
			orphanedBotRows: stop === "notification row" ? 0 : 1,
			tombstonedBotsSwept: 100,
			kvDeleteFailures: stop === "row budget" ? 0 : 1,
		});
		expect(kv.put).toHaveBeenCalledTimes(1);
		expect(await kv.get(cursorKey)).toEqual({ botId: bots[99], deletedAt });
		expect(kv.delete).toHaveBeenCalledWith(kvKeys.notification("bot_live", "retired"));
		expect(kv.delete.mock.calls.some(([key]) => key === bootstrapKey)).toBe(stop === "bootstrap key");

		kv.delete.mockClear().mockImplementation(removed);
		kv.put.mockClear();
		const retried = await pruneExpiredNotifications(kv, db, pruneOptions);
		expect(retried).toMatchObject({ orphanedBotRows: stop === "notification row" ? 1 : 0, tombstonedBotsSwept: 1, kvDeleteFailures: 0 });
		expect(kv.delete.mock.calls).toEqual(stop === "notification row" ? [[rowKey], [bootstrapKey]] : [[bootstrapKey]]);
		expect(kv.put).toHaveBeenCalledTimes(1);
		expect(await kv.get(cursorKey)).toEqual({ botId, deletedAt });
	},
);

it.each(["D1 delete", "cursor read", "cursor write"] as const)("leaves the cursor in place after a thrown %s", async (failure) => {
	const previous = { botId: "bot_a", deletedAt };
	const botId = "bot_b";
	await insertTombstonedBots([previous.botId, botId]);
	await insertNotification("row", botId).run();
	const kv = recordingKv();
	kv.values.set(cursorKey, JSON.stringify(previous));
	const error = new Error(`Scripted ${failure} failure`);
	if (failure === "cursor read") kv.get.mockRejectedValueOnce(error);
	if (failure === "cursor write") kv.put.mockRejectedValueOnce(error);
	const failingDb: D1DatabaseLike = {
		batch: (statements) => db.batch(statements as D1PreparedStatement[]),
		prepare: (query) => {
			if (failure === "D1 delete" && query.startsWith("DELETE FROM notifications WHERE notification_id IN")) throw error;
			return db.prepare(query);
		},
	};
	await expect(pruneExpiredNotifications(kv, failingDb, pruneOptions)).rejects.toBe(error);
	expect(await kv.get(cursorKey)).toEqual(previous);
	expect(kv.put).toHaveBeenCalledTimes(failure === "cursor write" ? 1 : 0);
	expect((await db.prepare("SELECT notification_id FROM notifications").all()).results).toEqual(
		failure === "cursor write" ? [] : [{ notification_id: "row" }],
	);
	const retry = await pruneExpiredNotifications(kv, db, pruneOptions);
	expect(retry).toMatchObject({ tombstonedBotsSwept: 1, kvDeleteFailures: 0 });
	expect(await kv.get(cursorKey)).toEqual({ botId, deletedAt });
});
