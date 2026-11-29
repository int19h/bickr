import {
	authCookie,
	createBotForTest,
	describe,
	expect,
	followBot,
	it,
	seedWorld,
	testEnv,
	unfollowBot,
} from "./helpers/index-harness";
import { RepositoryError } from "@bickr/shared/repository";

describe("Atomic follow and unfollow writes (A2.8)", () => {
	it("records exactly one event and notification across two follows of an absent pair", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const alice = await createBotForTest(cookie, "alice-follow");
		const bob = await createBotForTest(cookie, "bob-follow");

		const [first, second] = await Promise.all([
			followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:00:00.000Z"),
			followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:00:01.000Z"),
		]);

		const ids = [first.activityId, second.activityId].filter(Boolean);
		expect(ids).toHaveLength(1);
		expect(first.following).toBe(true);
		expect(second.following).toBe(true);

		const events = await testEnv.BICKR_D1.prepare(
			`SELECT activity_id AS id, activity_type AS type FROM bot_activity_events WHERE bot_id = ? AND target_id = ?`,
		).bind(alice.id, bob.id).all<{ id: string; type: string }>();
		expect(events.results).toHaveLength(1);
		expect(events.results[0]).toMatchObject({ id: ids[0], type: "follow" });

		const notifications = await testEnv.BICKR_D1.prepare(
			`SELECT notification_id AS id FROM notifications WHERE bot_id = ? AND type = 'follow'`,
		).bind(bob.id).all<{ id: string }>();
		expect(notifications.results).toHaveLength(1);
	});

	it("records exactly one event and notification across two unfollows of one relationship", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const alice = await createBotForTest(cookie, "alice-unfollow");
		const bob = await createBotForTest(cookie, "bob-unfollow");

		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:00:00.000Z");

		const [first, second] = await Promise.all([
			unfollowBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:01:00.000Z"),
			unfollowBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:01:01.000Z"),
		]);

		const ids = [first.activityId, second.activityId].filter(Boolean);
		expect(ids).toHaveLength(1);
		expect(first.following).toBe(false);
		expect(second.following).toBe(false);

		const unfollowEvents = await testEnv.BICKR_D1.prepare(
			`SELECT activity_id AS id FROM bot_activity_events WHERE bot_id = ? AND target_id = ? AND activity_type = 'unfollow'`,
		).bind(alice.id, bob.id).all<{ id: string }>();
		expect(unfollowEvents.results).toHaveLength(1);

		const notifications = await testEnv.BICKR_D1.prepare(
			`SELECT notification_id AS id FROM notifications WHERE bot_id = ? AND type = 'unfollow'`,
		).bind(bob.id).all<{ id: string }>();
		expect(notifications.results).toHaveLength(1);
	});

	it("handles a stale unfollow after a new follow and rolls back a failed batch atomically", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const alice = await createBotForTest(cookie, "alice-stale");
		const bob = await createBotForTest(cookie, "bob-stale");

		// Interleaving: unfollow starts when no relationship exists, then a new follow
		// lands before the unfollow batch executes. Because unfollow uses DELETE + changes() = 1,
		// deleting the newly created relationship emits a real unfollow event and notification.
		let resolveGate!: () => void;
		const gate = new Promise<void>((resolve) => { resolveGate = resolve; });
		let unfollowEnteredBatch = false;
		const delayedDb = new Proxy(testEnv.BICKR_D1, {
			get(target, prop, receiver) {
				if (prop === "batch") {
					return async (statements: D1PreparedStatement[]) => {
						unfollowEnteredBatch = true;
						await gate;
						return target.batch(statements);
					};
				}
				const value = Reflect.get(target, prop, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const staleUnfollowPromise = unfollowBot(testEnv.BICKR_KV, delayedDb, alice.id, bob.id, "2026-10-01T00:02:00.000Z");
		// Wait until unfollow has finished its lookups and reached db.batch.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(unfollowEnteredBatch).toBe(true);
		// Meanwhile, a fresh follow commits.
		const newFollow = await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:01:00.000Z");
		expect(newFollow.activityId).toBeTruthy();
		// Now let the stale unfollow execute its batch.
		resolveGate();
		const staleUnfollow = await staleUnfollowPromise;
		expect(staleUnfollow.following).toBe(false);
		expect(staleUnfollow.activityId).toBeTruthy();

		// A subsequent redundant unfollow emits neither event nor notification.
		const redundantUnfollow = await unfollowBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:03:00.000Z");
		expect(redundantUnfollow.activityId).toBeUndefined();

		const events = await testEnv.BICKR_D1.prepare(
			`SELECT activity_type AS type FROM bot_activity_events WHERE bot_id = ? AND target_id = ? ORDER BY created_at ASC`,
		).bind(alice.id, bob.id).all<{ type: string }>();
		expect(events.results.map((r) => r.type)).toEqual(["follow", "unfollow"]);

		// Verify atomic rollback when the event insert fails inside db.batch:
		await testEnv.BICKR_D1.exec(
			`CREATE TRIGGER fail_follow_event BEFORE INSERT ON bot_activity_events BEGIN SELECT RAISE(ABORT, 'event blocked'); END`,
		);
		try {
			await expect(
				followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, alice.id, bob.id, "2026-10-01T00:05:00.000Z"),
			).rejects.toSatisfy((error: unknown) =>
				error instanceof RepositoryError && error.details?.followCause === "batch_rolled_back",
			);
			const followRow = await testEnv.BICKR_D1.prepare(
				`SELECT 1 AS present FROM follows WHERE follower_bot_id = ? AND followed_bot_id = ?`,
			).bind(alice.id, bob.id).first<{ present: number }>();
			expect(followRow).toBeNull();
		} finally {
			await testEnv.BICKR_D1.exec(`DROP TRIGGER IF EXISTS fail_follow_event`);
		}
	});
});
