import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { humanNotificationUnreadStop } from "@bickr/shared/model";
import {
	archiveHumanNotification,
	listHumanNotifications,
	markHumanNotificationRead,
} from "@bickr/shared/social";
import type { D1DatabaseLike } from "@bickr/shared/storage";
import { resetD1Schema } from "./helpers/d1-schema";

/**
 * The unread count stops after a fixed number of matching rows. These tests
 * run that statement on D1 and check the pair the list returns. World and bot
 * scopes are checked by the pair only.
 */

const userId = "usr_count";
const readAt = "2026-04-01T00:00:00.000Z";

type SeedRow = {
	id: string;
	userId?: string;
	worldId?: string;
	actorBotId?: string | null;
	notificationType?: string;
	createdAt: string;
	readAt?: string | null;
	archivedAt?: string | null;
};

function db(): D1DatabaseLike {
	return testEnv.BICKR_D1 as unknown as D1DatabaseLike;
}

function stamp(index: number): string {
	const hours = Math.floor(index / 3600);
	const minutes = Math.floor(index / 60) % 60;
	const seconds = index % 60;
	return `2026-03-01T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.000Z`;
}

/** Captures each bound statement, then runs it on the test database. */
function recordingD1(statements: { sql: string; binds: unknown[] }[]): D1Database {
	const database = testEnv.BICKR_D1;
	return new Proxy(database, {
		get(target, key, receiver) {
			if (key !== "prepare") return Reflect.get(target, key, receiver);
			return (sql: string) => {
				const prepared = target.prepare(sql);
				return new Proxy(prepared, {
					get(statement, member, statementReceiver) {
						if (member !== "bind") return Reflect.get(statement, member, statementReceiver);
						return (...binds: unknown[]) => {
							statements.push({ sql, binds });
							return statement.bind(...binds);
						};
					},
				});
			};
		},
	});
}

async function insertRows(rows: SeedRow[]): Promise<void> {
	const sql = `INSERT INTO human_notifications (
		notification_id, user_id, world_id, event_key, notification_type,
		actor_bot_id, title, body, url_path, created_at, read_at, archived_at
	) VALUES (?, ?, ?, ?, ?, ?, 'Title', 'Body', '/', ?, ?, ?)`;
	for (let start = 0; start < rows.length; start += 80) {
		const chunk = rows.slice(start, start + 80);
		await testEnv.BICKR_D1.batch(chunk.map((row) => testEnv.BICKR_D1.prepare(sql).bind(
			row.id,
			row.userId ?? userId,
			row.worldId ?? "wld_one",
			`evt_${row.id}`,
			row.notificationType ?? "mention",
			row.actorBotId === undefined ? "bot_a" : row.actorBotId,
			row.createdAt,
			row.readAt ?? null,
			row.archivedAt ?? null,
		)));
	}
}

function unreadBatch(count: number, start: number, overrides: Partial<SeedRow> = {}): SeedRow[] {
	return Array.from({ length: count }, (_, offset) => {
		const index = start + offset;
		const kinds = ["mention", "thread_created", "comment_created"] as const;
		return {
			id: `hnt_${String(index).padStart(5, "0")}`,
			createdAt: stamp(index),
			notificationType: kinds[index % kinds.length],
			actorBotId: index % 5 === 0 ? null : index % 2 === 0 ? "bot_a" : "bot_b",
			...overrides,
		};
	});
}

describe("human notification unread count", () => {
	beforeEach(async () => {
		await resetD1Schema(testEnv.BICKR_D1);
	});

	it("stops the unscoped count at 100 rows on the user unread keyset, including after the inbox grows", async () => {
		await insertRows(unreadBatch(2500, 0, { worldId: "wld_dense" }));
		await expectBoundedUnscopedCount();
		await insertRows(unreadBatch(2500, 2500, { worldId: "wld_dense" }));
		await expectBoundedUnscopedCount();
	}, 60_000);

	it("returns an exact pair below the stop and a capped pair at and above it", async () => {
		await expectPair(0, false);
		await insertRows(unreadBatch(1, 0));
		await expectPair(1, false);
		await insertRows(unreadBatch(98, 1));
		await expectPair(99, false);
		await insertRows(unreadBatch(1, 99));
		await expectPair(100, true);
		await insertRows(unreadBatch(1, 100));
		await expectPair(100, true);
		await insertRows(unreadBatch(400, 101));
		await expectPair(100, true);
	}, 60_000);

	it("counts only this user's unread unarchived rows, for either status and any page", async () => {
		await insertRows([
			...unreadBatch(7, 0, { worldId: "wld_one" }),
			...unreadBatch(4, 7, { worldId: "wld_one", readAt }),
			...unreadBatch(3, 11, { worldId: "wld_one", archivedAt: readAt }),
			...unreadBatch(5, 14, { userId: "usr_other", worldId: "wld_one" }),
			...unreadBatch(2, 19, { worldId: "wld_two" }),
		]);

		const unreadPage = await listHumanNotifications(db(), userId, "unread", 1, 3);
		expect(unreadPage).toMatchObject({ unreadCount: 9, unreadCountCapped: false, hasMore: true });
		expect(unreadPage.notifications).toHaveLength(1);

		const allPage = await listHumanNotifications(db(), userId, "all", 50, 0);
		expect(allPage).toMatchObject({ unreadCount: 9, unreadCountCapped: false, hasMore: false });
		expect(allPage.notifications.length).toBeGreaterThan(unreadPage.notifications.length);

		const pastEnd = await listHumanNotifications(db(), userId, "unread", 30, 100);
		expect(pastEnd).toMatchObject({ unreadCount: 9, unreadCountCapped: false, hasMore: false });
		expect(pastEnd.notifications).toEqual([]);
	});

	it("drops one exact unread row on read or archive, and stays capped when one row leaves a larger inbox", async () => {
		await insertRows(unreadBatch(100, 0));
		const capped = await listHumanNotifications(db(), userId, "unread", 30, 0);
		expect(capped).toMatchObject({ unreadCount: 100, unreadCountCapped: true });
		const target = capped.notifications[0]?.id;
		expect(target).toBeDefined();

		await markHumanNotificationRead(db(), userId, target!);
		const afterRead = await listHumanNotifications(db(), userId, "all", 30, 0);
		expect(afterRead).toMatchObject({ unreadCount: 99, unreadCountCapped: false });

		await archiveHumanNotification(db(), userId, target!);
		const afterArchiveOfRead = await listHumanNotifications(db(), userId, "unread", 30, 0);
		expect(afterArchiveOfRead).toMatchObject({ unreadCount: 99, unreadCountCapped: false });

		await resetD1Schema(testEnv.BICKR_D1);
		await insertRows(unreadBatch(100, 0));
		const archiveTarget = (await listHumanNotifications(db(), userId, "unread", 1, 0)).notifications[0]?.id;
		expect(archiveTarget).toBeDefined();
		await archiveHumanNotification(db(), userId, archiveTarget!);
		expect(await listHumanNotifications(db(), userId, "unread", 1, 0)).toMatchObject({
			unreadCount: 99,
			unreadCountCapped: false,
		});

		await resetD1Schema(testEnv.BICKR_D1);
		await insertRows(unreadBatch(101, 0));
		const stillCappedTarget = (await listHumanNotifications(db(), userId, "unread", 1, 0)).notifications[0]?.id;
		expect(stillCappedTarget).toBeDefined();
		await markHumanNotificationRead(db(), userId, stillCappedTarget!);
		const stillCapped = await listHumanNotifications(db(), userId, "unread", 1, 0);
		expect(stillCapped).toMatchObject({ unreadCount: 100, unreadCountCapped: true, hasMore: true });
		expect(stillCapped.notifications).toHaveLength(1);
	}, 60_000);

	it("reports world and bot pairs without using the page length", async () => {
		await insertRows([
			...unreadBatch(2, 0, { worldId: "wld_one", actorBotId: "bot_a" }),
			...unreadBatch(1, 2, { worldId: "wld_one", actorBotId: null }),
			...unreadBatch(3, 3, { worldId: "wld_one", actorBotId: "bot_a", readAt }),
			...unreadBatch(1, 6, { worldId: "wld_one", actorBotId: "bot_a", archivedAt: readAt }),
			...unreadBatch(4, 7, { worldId: "wld_two", actorBotId: "bot_a" }),
			...unreadBatch(2, 11, { worldId: "wld_one", actorBotId: "bot_b" }),
			...unreadBatch(5, 13, { userId: "usr_other", worldId: "wld_one", actorBotId: "bot_a" }),
		]);

		const world = await listHumanNotifications(db(), userId, "all", 1, 0, { scopeType: "world", scopeId: "wld_one" });
		expect(world).toMatchObject({ unreadCount: 5, unreadCountCapped: false, hasMore: true });
		expect(world.notifications).toHaveLength(1);

		const bot = await listHumanNotifications(db(), userId, "unread", 1, 6, { scopeType: "bot", scopeId: "bot_a" });
		expect(bot).toMatchObject({ unreadCount: 6, unreadCountCapped: false, hasMore: false });
		expect(bot.notifications).toEqual([]);

		await insertRows(unreadBatch(101, 100, { worldId: "wld_cap", actorBotId: "bot_cap" }));
		expect(await listHumanNotifications(db(), userId, "unread", 1, 0, { scopeType: "world", scopeId: "wld_cap" })).toMatchObject({
			unreadCount: 100,
			unreadCountCapped: true,
		});
		expect(await listHumanNotifications(db(), userId, "unread", 1, 0, { scopeType: "bot", scopeId: "bot_cap" })).toMatchObject({
			unreadCount: 100,
			unreadCountCapped: true,
		});
	});
});

async function expectPair(unreadCount: number, unreadCountCapped: boolean): Promise<void> {
	expect(await listHumanNotifications(db(), userId, "unread", 30, 0)).toMatchObject({
		unreadCount,
		unreadCountCapped,
	});
}

async function expectBoundedUnscopedCount(): Promise<void> {
	const statements: { sql: string; binds: unknown[] }[] = [];
	const summary = await listHumanNotifications(recordingD1(statements) as unknown as D1DatabaseLike, userId, "unread", 30, 0);
	expect(summary).toMatchObject({ unreadCount: humanNotificationUnreadStop, unreadCountCapped: true });

	const count = statements.find((statement) => statement.sql.includes("COUNT(*)"));
	expect(count, "count statement").toBeDefined();
	expect(count!.sql).toContain("SELECT 1");
	expect(count!.sql).toContain(`LIMIT ${humanNotificationUnreadStop}`);
	expect(count!.sql).not.toContain("INDEXED BY");
	expect(count!.binds).toEqual([userId]);

	const counted = await testEnv.BICKR_D1.prepare(count!.sql).bind(...count!.binds).all<{ count: number }>();
	expect(counted.results?.[0]?.count).toBe(humanNotificationUnreadStop);
	expect(counted.meta.rows_read).toBeGreaterThan(0);
	expect(counted.meta.rows_read).toBeLessThanOrEqual(humanNotificationUnreadStop);

	const plan = await testEnv.BICKR_D1.prepare(`EXPLAIN QUERY PLAN ${count!.sql}`).bind(...count!.binds).all<{ detail: string }>();
	const details = plan.results.map((row) => row.detail).join("\n");
	expect(details).toContain("human_notifications_user_unread_keyset");

	const list = statements.find((statement) => statement.sql.includes("OFFSET ?"));
	expect(list?.sql).toContain("ORDER BY hn.created_at DESC, hn.notification_id DESC");
}
