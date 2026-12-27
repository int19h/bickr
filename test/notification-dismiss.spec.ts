import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { onRequestPatch } from "../apps/web/functions/api/me/notifications/[notificationId]";
import { onRequestGet as getNotificationsRoute } from "../apps/web/functions/api/me/notifications";
import { resetD1Schema } from "./helpers/d1-schema";
import { authCookie, authCookieFor, contextFor, jsonRequest, userIdForHandle } from "./helpers/index-harness";

/**
 * Dismiss sends `{ archive: true }` and the row leaves every list. Mark read
 * sends `{ read: true }` and the row stays in the all list.
 */

const createdAt = "2026-06-01T00:00:00.000Z";

function notificationInsert(id: string, userId: string) {
	return testEnv.BICKR_D1
		.prepare(
			`INSERT INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, title, body, url_path, created_at
			) VALUES (?, ?, 'wld_dismiss', ?, 'thread_created', 'bot_dismiss', 'Title', 'Body', '/', ?)`,
		)
		.bind(id, userId, `evt_${id}`, createdAt);
}

async function patchNotification(cookie: string, id: string, body: { archive: true } | { read: boolean }): Promise<Response> {
	return onRequestPatch(contextFor<typeof onRequestPatch>(
		jsonRequest(`http://example.com/api/me/notifications/${id}`, "PATCH", body, cookie),
		{ notificationId: id },
	));
}

async function listedIds(cookie: string, status: "unread" | "all"): Promise<string[]> {
	const response = await getNotificationsRoute(contextFor<typeof getNotificationsRoute>(
		new Request(`http://example.com/api/me/notifications?status=${status}`, { headers: { cookie } }),
	));
	expect(response.status).toBe(200);
	const payload = await response.json() as { data: { notifications: { id: string }[] } };
	return payload.data.notifications.map((notification) => notification.id);
}

async function storedRow(id: string): Promise<{ readAt: string | null; archivedAt: string | null }> {
	const row = await testEnv.BICKR_D1
		.prepare(
			`SELECT read_at AS readAt, archived_at AS archivedAt
			 FROM human_notifications
			 WHERE notification_id = ?`,
		)
		.bind(id)
		.first<{ readAt: string | null; archivedAt: string | null }>();
	if (!row) {
		throw new Error(`Missing notification ${id}.`);
	}
	return row;
}

describe("dismiss archives a human notification", () => {
	beforeEach(async () => {
		await resetD1Schema(testEnv.BICKR_D1);
	});

	it("archives the caller's row out of both lists and leaves another user's row unchanged", async () => {
		const ownerCookie = await authCookie();
		const otherCookie = await authCookieFor({ subject: "88001", login: "noteother", displayName: "Note Other" });
		const ownerId = await userIdForHandle("octocat");
		const otherId = await userIdForHandle("noteother");
		await testEnv.BICKR_D1.batch([
			notificationInsert("hnt_dismiss_archive", ownerId),
			notificationInsert("hnt_dismiss_read", ownerId),
			notificationInsert("hnt_dismiss_other", otherId),
		]);

		const archived = await patchNotification(ownerCookie, "hnt_dismiss_archive", { archive: true });
		expect(archived.status).toBe(200);
		expect(await listedIds(ownerCookie, "unread")).not.toContain("hnt_dismiss_archive");
		expect(await listedIds(ownerCookie, "all")).not.toContain("hnt_dismiss_archive");
		const archivedRow = await storedRow("hnt_dismiss_archive");
		expect(archivedRow.readAt).toEqual(expect.any(String));
		expect(archivedRow.archivedAt).toEqual(expect.any(String));

		const foreign = await patchNotification(ownerCookie, "hnt_dismiss_other", { archive: true });
		expect(foreign.status).toBe(200);
		expect(await storedRow("hnt_dismiss_other")).toEqual({ readAt: null, archivedAt: null });
		expect(await listedIds(otherCookie, "unread")).toContain("hnt_dismiss_other");
		expect(await listedIds(otherCookie, "all")).toContain("hnt_dismiss_other");

		const read = await patchNotification(ownerCookie, "hnt_dismiss_read", { read: true });
		expect(read.status).toBe(200);
		expect(await listedIds(ownerCookie, "all")).toContain("hnt_dismiss_read");
		expect((await storedRow("hnt_dismiss_read")).readAt).toEqual(expect.any(String));
		expect((await storedRow("hnt_dismiss_read")).archivedAt).toBeNull();
	});
});
