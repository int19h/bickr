import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { deliverHumanNotificationFanout, enqueueHumanNotificationFanout, runHumanNotificationFanout, scheduleHumanNotificationFanout } from "@bickr/shared/human-notification-fanout";
import { substringIndexFields } from "@bickr/shared/indexed-substring-search";
import type { D1DatabaseLike, D1PreparedStatementLike } from "@bickr/shared/storage";
import { resetD1Schema } from "./helpers/d1-schema";
import { runHumanNotificationFanout as runLegacyHumanNotificationFanout } from "./fixtures/human-notification-fanout-31bef9c5";

const db = env.BICKR_D1 as unknown as D1DatabaseLike;
const createdAt = "2026-10-01T00:00:00.000Z";
const now = "2026-10-02T00:00:00.000Z";
const worldId = "wld_fanout";
const input = {
	audience: { kind: "subscriptions" as const, scopes: [{ scopeType: "world" as const, scopeId: worldId }] },
	source: { kind: "world" as const, id: worldId, revision: 1 },
	notification: { worldId, eventKey: "event1", notificationType: "thread_created" as const, title: "Title", body: "Body", urlPath: "/", now: createdAt },
};

beforeEach(async () => {
	await resetD1Schema(env.BICKR_D1);
	await claim("world_handle", "global", "fanout", "world", worldId, "usr_editor");
	await db.prepare(`INSERT INTO worlds_index (world_id,handle,name,description,created_by_user_id,visibility,created_at,updated_at)
		VALUES (?, 'fanout', 'Fanout', '', 'usr_editor', 'public', ?, ?)`).bind(worldId, createdAt, createdAt).run();
});

async function claim(key: string, scope: string, handle: string, kind: string, id: string, owner: string) {
	await db.prepare(`INSERT INTO entity_lifecycle_identity_claims (key_kind,key_scope,key_value,entity_kind,entity_id,owner_user_id,claim_state,created_at,updated_at)
		VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`).bind(key, scope, handle, kind, id, owner, createdAt, createdAt).run();
}

async function recipients(count: number) {
	const ids = Array.from({ length: count }, (_, index) => `usr_${String(index).padStart(4, "0")}`);
	for (let i = 0; i < ids.length; i += 50) {
		await db.batch(ids.slice(i, i + 50).flatMap(id => [
			db.prepare(`INSERT INTO entity_lifecycle_identity_claims (key_kind,key_scope,key_value,entity_kind,entity_id,owner_user_id,claim_state,created_at,updated_at) VALUES ('user_handle','global',?,'account',?,?,'active',?,?)`).bind(id,id,id,createdAt,createdAt),
			db.prepare(`INSERT INTO users_index (user_id,handle,display_name,created_at,updated_at) VALUES (?, ?, ?, ?, ?)`).bind(id, id, id, createdAt, createdAt),
			db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
				VALUES (?, ?, ?, 'world', ?, 1, 0, ?, ?)`).bind(id, id, worldId, worldId, createdAt, createdAt),
		]));
	}
	return ids;
}

async function members(owners: string[]) {
	for (let start = 0; start < owners.length; start += 50) {
		await db.batch(owners.slice(start, start + 50).flatMap((owner, offset) => {
			const id = `bot_member_${start + offset}`;
			return [
				db.prepare(`INSERT INTO entity_lifecycle_identity_claims (key_kind,key_scope,key_value,entity_kind,entity_id,owner_user_id,claim_state,created_at,updated_at)
					VALUES ('bot_handle',?,?,'bot',?,?,'active',?,?)`).bind(worldId,id,id,owner,createdAt,createdAt),
				db.prepare(`INSERT INTO bots_index (bot_id,home_world_id,home_world_handle,handle,display_name,owner_user_id,short_bio,created_at,updated_at)
					VALUES (?,?,'fanout',?,'Member',?,'',?,?)`).bind(id,worldId,id,owner,createdAt,createdAt),
			];
		}));
	}
}

async function count() { return (await db.prepare("SELECT COUNT(*) AS n FROM human_notifications").first<{ n: number }>())!.n; }

function measuredD1() {
	const native = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
	let rowsRead = 0;
	let rowsWritten = 0;
	const record = (meta: Record<string, unknown> | undefined) => {
		rowsRead += Number(meta?.rows_read ?? 0);
		rowsWritten += Number(meta?.rows_written ?? 0);
	};
	const wrap = (statement: D1PreparedStatementLike): D1PreparedStatementLike => {
		const wrapped: D1PreparedStatementLike = {
			bind: (...args) => wrap(statement.bind(...args)),
			first: async <T>() => {
				const result = await statement.all<T>();
				record(result.meta);
				return result.results?.[0] ?? null;
			},
			all: async <T>() => { const result = await statement.all<T>(); record(result.meta); return result; },
			run: async () => { const result = await statement.run(); record(result.meta); return result; },
		};
		native.set(wrapped, statement);
		return wrapped;
	};
	return {
		database: {
			prepare: (sql: string) => wrap(db.prepare(sql)),
			batch: async (statements: D1PreparedStatementLike[]) => {
				const results = await db.batch(statements.map(statement => native.get(statement) ?? statement));
				for (const result of results) record(result.meta);
				return results;
			},
		} as D1DatabaseLike,
		totals: () => ({ rowsRead, rowsWritten }),
	};
}

async function overlappingAudience() {
	const ids = await recipients(170);
	await db.prepare("DELETE FROM human_subscriptions").run();
	for (let start = 0; start < ids.length; start += 50) {
		await db.batch(ids.slice(start, start + 50).flatMap((id, offset) => {
			const index = start + offset;
			return [
				...(index >= 50 ? [db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
					VALUES (?, ?, ?, 'world', ?, 1, 0, ?, ?)`).bind(`world:${id}`, id, worldId, worldId, createdAt, createdAt)] : []),
				...(index < 120 ? [db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
					VALUES (?, ?, ?, 'bot', 'bot_a', 1, 0, ?, ?)`).bind(`bot:${id}`, id, worldId, createdAt, createdAt)] : []),
			];
		}));
	}
	return { ...input, audience: { kind: "subscriptions" as const, scopes: [...input.audience.scopes, { scopeType: "bot" as const, scopeId: "bot_a" }] } };
}

async function expectCompleteOverlappingDelivery() {
	expect(await db.prepare(`SELECT COUNT(*) AS rows, COUNT(DISTINCT user_id || ':' || event_key) AS deliveries FROM human_notifications`).first()).toEqual({ rows: 170, deliveries: 170 });
}

async function createCommentSource() {
	await db.batch([
		db.prepare(`INSERT INTO forums_index (forum_id,world_id,world_handle,handle,description,created_by_user_id,created_at,updated_at)
			VALUES ('frm_source',?,'fanout','source','','usr_editor',?,?)`).bind(worldId,createdAt,createdAt),
		db.prepare(`INSERT INTO threads_index (thread_id,world_id,world_handle,forum_id,forum_handle,author_bot_id,author_handle,author_display_name,title,body_preview,search_text,search_short_tokens,created_at,last_activity_at)
			VALUES ('thr_source',?,'fanout','frm_source','source','bot_source','source','Source','Title','Body','Body',?,?,?)`).bind(worldId, substringIndexFields("Body").shortTokens, createdAt, createdAt),
		db.prepare(`INSERT INTO comments_index (comment_id,thread_id,world_id,forum_id,author_bot_id,author_handle,body_preview,search_text,search_short_tokens,created_at)
			VALUES ('cmt_source','thr_source',?,'frm_source','bot_source','source','Body','Body',?,?)`).bind(worldId, substringIndexFields("Body").shortTokens, createdAt),
	]);
}

async function spotlightCommentJob() {
	const [sender, subscriber] = await recipients(2);
	await members([sender!]);
	await createCommentSource();
	const spotlightSender = { version: 1 as const, userId: sender!, spotlightId: "spt_fixture" };
	const eventId = await enqueueHumanNotificationFanout(db, {
		...input, source: { kind: "comment", id: "cmt_source" }, spotlightSender,
		notification: {
			...input.notification, eventKey: "comment_created:cmt_source", notificationType: "comment_created",
			actor: { id: "bot_member_0", handle: "author", displayName: { lang: null, text: "Author" } },
			sourceType: "comment", sourceId: "cmt_source",
		},
	});
	return { sender, subscriber, eventId, spotlightId: spotlightSender.spotlightId };
}

describe("Spotlight sender fanout", () => {
	it.each(["subscribed", "unsubscribed", "empty"] as const)("marks the sender once with a %s audience", async (audience) => {
		const { sender, subscriber, eventId, spotlightId } = await spotlightCommentJob();
		if (audience !== "subscribed") await db.prepare("DELETE FROM human_subscriptions WHERE user_id = ?").bind(sender).run();
		if (audience === "empty") await db.prepare("DELETE FROM human_subscriptions WHERE user_id = ?").bind(subscriber).run();
		await Promise.all([deliverHumanNotificationFanout(db, eventId, now), runHumanNotificationFanout(db, now)]);
		const rows = await db.prepare("SELECT user_id, event_key, spotlight_id, spotlight_label FROM human_notifications ORDER BY user_id").all();
		expect(rows.results).toEqual([
			{ user_id: sender, event_key: "comment_created:cmt_source", spotlight_id: spotlightId, spotlight_label: "spotlight" },
			...(audience === "empty" ? [] : [{ user_id: subscriber, event_key: "comment_created:cmt_source", spotlight_id: null, spotlight_label: null }]),
		]);
	});

	it("annotates an existing notice with its read and archive state and resumes after maintenance", async () => {
		const { sender, eventId, spotlightId } = await spotlightCommentJob();
		await db.prepare(`INSERT INTO human_notifications
			(notification_id,user_id,world_id,event_key,notification_type,title,body,url_path,created_at,read_at,archived_at)
			VALUES ('previous', ?, ?, 'comment_created:cmt_source', 'comment_created', 'Old', 'Old', '/', ?, ?, ?)`)
			.bind(sender, worldId, createdAt, now, now).run();
		const switchMaintenance = (enabled: number) => db.prepare("UPDATE maintenance_control SET enabled = ?, activated_at = ? WHERE id = 1")
			.bind(enabled, enabled ? now : null).run();
		const freezing: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: async statements => {
			await switchMaintenance(1);
			return db.batch(statements);
		} };
		expect(await runHumanNotificationFanout(freezing, now)).toMatchObject({ pending: true, recipients: 0 });
		expect(await deliverHumanNotificationFanout(db, eventId, now)).toMatchObject({ pending: true, recipients: 0 });
		expect(await db.prepare("SELECT spotlight_id FROM human_notifications WHERE notification_id = 'previous'").first()).toEqual({ spotlight_id: null });
		expect(await db.prepare("SELECT phase, scope_index, user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(eventId).first())
			.toEqual({ phase: "pending", scope_index: 0, user_cursor: "" });
		await switchMaintenance(0);
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ pending: false });
		expect(await db.prepare("SELECT spotlight_id, read_at, archived_at FROM human_notifications WHERE notification_id = 'previous'").first())
			.toEqual({ spotlight_id: spotlightId, read_at: now, archived_at: now });
		expect(await count()).toBe(2);
	});

	it("suppresses the sender notice if its comment was deleted before the scheduled pump", async () => {
		await spotlightCommentJob();
		await db.prepare("UPDATE comments_index SET deleted_at = ? WHERE comment_id = 'cmt_source'").bind(now).run();
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ pending: false });
		expect(await count()).toBe(0);
	});

	it("reports a sender obligation that expired before delivery", async () => {
		await spotlightCommentJob();
		const log = vi.spyOn(console, "warn");
		try {
			expect(await runHumanNotificationFanout(db, "2026-12-01T00:00:00.000Z"))
				.toMatchObject({ expiredJobs: 1, pending: false });
			expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "spotlight_sender_fanout_expired", count: 1 }));
		} finally {
			log.mockRestore();
		}
		expect(await count()).toBe(0);
	});
});

describe("human notification fanout", () => {
	it("bounds each page at 50 and resumes through a 123-person audience without duplicates", async () => {
		await recipients(123);
		await enqueueHumanNotificationFanout(db, input);
		expect(await count()).toBe(0);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ pages: 1, recipients: 50, pending: true });
		expect(await count()).toBe(50);
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(100);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 23, pending: false });
		expect(await count()).toBe(123);
		await enqueueHumanNotificationFanout(db, input);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ pages: 0 });
		expect(await db.prepare("SELECT event_json FROM human_notification_fanout").first()).toEqual({ event_json: null });
	});

	it("fences stale batches even after delivered rows have been removed", async () => {
		await recipients(60);
		await enqueueHumanNotificationFanout(db, input);
		let page: D1PreparedStatementLike[] = [];
		const capture: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: async statements => {
			page = statements;
			return db.batch(statements);
		} };
		await runHumanNotificationFanout(capture, now, { maxPages: 1 });
		expect(await count()).toBe(50);
		await db.prepare("DELETE FROM human_notifications").run();
		await db.batch(page);
		expect(await count()).toBe(0);
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(10);
	});

	it("rolls back notification inserts when the cursor commit fails", async () => {
		await recipients(3);
		await enqueueHumanNotificationFanout(db, input);
		const failing: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: statements =>
			db.batch([...statements.slice(0, 1), db.prepare("INSERT INTO missing_fanout_table VALUES (1)"), ...statements.slice(1)]) };
		await expect(runHumanNotificationFanout(failing, now)).rejects.toThrow();
		expect(await count()).toBe(0);
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(3);
	});

	it("checks recipient and source deletion inside the delivery transaction", async () => {
		await recipients(3);
		await enqueueHumanNotificationFanout(db, input);
		const deleting: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: async statements => {
			await db.prepare("UPDATE users_index SET lifecycle_state = 'deleting' WHERE user_id = 'usr_0000'").run();
			return db.batch(statements);
		} };
		await runHumanNotificationFanout(deleting, now);
		expect(await count()).toBe(2);
		await enqueueHumanNotificationFanout(db, { ...input, notification: { ...input.notification, eventKey: "event2" } });
		await db.prepare("UPDATE worlds_index SET deleted_at = ?").bind(now).run();
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(2);
	});

	it("deduplicates overlapping subscriptions and excludes same-time subscriptions added after publication", async () => {
		await recipients(2);
		await db.prepare("DELETE FROM human_subscriptions WHERE user_id = 'usr_0001'").run();
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			SELECT subscription_id || '-bot', user_id,world_id,'bot','bot_a',active,auto_created,created_at,updated_at FROM human_subscriptions`).run();
		await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			VALUES ('late', 'usr_0001', ?, 'world', ?, 1, 0, ?, ?)`).bind(worldId, worldId, createdAt, createdAt).run();
		await runHumanNotificationFanout(db, now);
		expect(await count()).toBe(1);
	});

	it("coalesces unread world changes without replacing newer text or changing read anchors", async () => {
		const [owner] = await recipients(1);
		await claim("bot_handle", worldId, "member", "bot", "bot_member", owner!);
		await db.prepare(`INSERT INTO bots_index (bot_id,home_world_id,home_world_handle,handle,display_name,owner_user_id,short_bio,created_at,updated_at)
			VALUES ('bot_member', ?, 'fanout', 'member', 'Member', ?, '', ?, ?)`).bind(worldId, owner, createdAt, createdAt).run();
		const settings = { ...input, audience: { kind: "world_owners" as const, worldId, excludeUserId: "usr_editor" },
			notification: { ...input.notification, eventKey: "settings1", notificationType: "world_settings_changed" as const } };
		await enqueueHumanNotificationFanout(db, settings);
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		const first = await db.prepare("SELECT rowid, notification_id FROM human_notifications").first();
		await enqueueHumanNotificationFanout(db, { ...settings, source: { ...settings.source, revision: 2 }, notification: { ...settings.notification, eventKey: "settings2", now: createdAt, title: "New settings" } });
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(1);
		expect(await db.prepare("SELECT rowid, notification_id FROM human_notifications").first()).toEqual(first);
		expect(await db.prepare("SELECT title FROM human_notifications").first()).toEqual({ title: "New settings" });
		await enqueueHumanNotificationFanout(db, { ...settings, notification: { ...settings.notification, eventKey: "delayed_old", title: "Old settings" } });
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await db.prepare("SELECT title FROM human_notifications").first()).toEqual({ title: "New settings" });
		await db.prepare("UPDATE human_notifications SET read_at = ?").bind(now).run();
		await enqueueHumanNotificationFanout(db, { ...settings, source: { ...settings.source, revision: 3 }, notification: { ...settings.notification, eventKey: "settings3", now } });
		await runHumanNotificationFanout(db, now, { maxPages: 1 });
		expect(await count()).toBe(2);
	});

	it("expires pending jobs at the feed retention cutoff", async () => {
		await recipients(1);
		await enqueueHumanNotificationFanout(db, input);
		expect(await runHumanNotificationFanout(db, "2026-11-01T00:00:00.000Z")).toMatchObject({ expiredJobs: 1, pages: 0, pending: false });
		expect(await count()).toBe(0);
	});

	it("excludes reactivation after an event but keeps redundant active updates eligible", async () => {
		await recipients(2);
		await db.prepare("UPDATE human_subscriptions SET active = 0 WHERE user_id = 'usr_0000'").run();
		await enqueueHumanNotificationFanout(db, input);
		await db.prepare("UPDATE human_subscriptions SET active = 1, updated_at = ?").bind(createdAt).run();
		await runHumanNotificationFanout(db, now);
		expect((await db.prepare("SELECT user_id FROM human_notifications").all()).results).toEqual([{ user_id: "usr_0001" }]);
	});

	it("advances through bounded pages when every subscription is newer than the event", async () => {
		await enqueueHumanNotificationFanout(db, input);
		await recipients(123);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 0, pending: true });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout").first()).toEqual({ user_cursor: "usr_0049" });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 0, pending: true });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 0, pending: false });
		expect(await count()).toBe(0);
	});

	it("seeks past large owner groups and checks late memberships through an indexed range", async () => {
		const [owner] = await recipients(1);
		await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "world_owners", worldId, excludeUserId: "usr_editor" } });
		await members(Array.from({ length: 300 }, () => owner!));
		const pageReads: number[] = [];
		const nativeStatements = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
		function track(statement: D1PreparedStatementLike, sql: string): D1PreparedStatementLike {
			const tracked: D1PreparedStatementLike = {
				bind: (...args) => track(statement.bind(...args), sql),
				first: <T>() => statement.first<T>(),
				run: () => statement.run(),
				all: async <T>() => {
					const result = await statement.all<T>();
					if (sql.startsWith("WITH RECURSIVE audience")) pageReads.push(Number(result.meta?.rows_read));
					return result;
				},
			};
			nativeStatements.set(tracked, statement);
			return tracked;
		}
		const measured: D1DatabaseLike = {
			prepare: sql => track(db.prepare(sql), sql),
			batch: statements => db.batch(statements.map(statement => nativeStatements.get(statement) ?? statement)),
		};
		expect(await runHumanNotificationFanout(measured, now, { maxPages: 1 })).toMatchObject({ recipients: 0, pending: false });
		expect(pageReads).toHaveLength(1);
		expect(pageReads[0]).toBeLessThan(10);
		const eligible = await db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM bots_index WHERE home_world_id = ?
			AND lifecycle_state = 'active' AND deleted_at IS NULL AND owner_user_id = ? AND membership_after_sequence < ? LIMIT 1`)
			.bind(worldId, owner, 1).all<{ detail: string }>();
		const plan = eligible.results?.map(row => row.detail).join(" ");
		expect(plan).toContain("bots_index_human_fanout");
		expect(plan).toContain("membership_after_sequence<?");
	});

	it("resumes distinct owners in pages of 50 without duplicate notifications", async () => {
		const owners = await recipients(123);
		await members(owners.flatMap(owner => [owner, owner]));
		await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "world_owners", worldId, excludeUserId: owners[0]! } });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 49, pending: true });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout").first()).toEqual({ user_cursor: "usr_0049" });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 23, pending: false });
		expect(await count()).toBe(122);
	});

	it("excludes world membership created after publication in the same millisecond", async () => {
		const owners = await recipients(2);
		async function addMember(index: number) {
			const id = `bot_member_${index}`;
			await claim("bot_handle", worldId, id, "bot", id, owners[index]!);
			await db.prepare(`INSERT INTO bots_index (bot_id,home_world_id,home_world_handle,handle,display_name,owner_user_id,short_bio,created_at,updated_at)
				VALUES (?, ?, 'fanout', ?, 'Member', ?, '', ?, ?)`).bind(id, worldId, id, owners[index], createdAt, createdAt).run();
		}
		await addMember(0);
		await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "world_owners", worldId, excludeUserId: "usr_editor" },
			notification: { ...input.notification, notificationType: "world_settings_changed" } });
		await addMember(1);
		await runHumanNotificationFanout(db, now);
		expect((await db.prepare("SELECT user_id FROM human_notifications").all()).results).toEqual([{ user_id: owners[0] }]);
	});

	it("finishes small multi-scope jobs within one pump invocation", async () => {
		await recipients(3);
		await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "forum", scopeId: "frm_empty" }] } });
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ pages: 1, recipients: 3, pending: false });
	});

	it.each(["comment", "thread", "forum"] as const)("suppresses delivery when its %s is deleted", async kind => {
		await recipients(1);
		await db.batch([
			db.prepare(`INSERT INTO forums_index (forum_id,world_id,world_handle,handle,description,created_by_user_id,created_at,updated_at)
				VALUES ('frm_source',?,'fanout','source','','usr_editor',?,?)`).bind(worldId,createdAt,createdAt),
			db.prepare(`INSERT INTO threads_index (thread_id,world_id,world_handle,forum_id,forum_handle,author_bot_id,author_handle,author_display_name,title,body_preview,search_text,search_short_tokens,created_at,last_activity_at)
				VALUES ('thr_source',?,'fanout','frm_source','source','bot_source','source','Source','Title','Body','Body',?,?,?)`).bind(worldId, substringIndexFields("Body").shortTokens, createdAt, createdAt),
			db.prepare(`INSERT INTO comments_index (comment_id,thread_id,world_id,forum_id,author_bot_id,author_handle,body_preview,search_text,search_short_tokens,created_at)
				VALUES ('cmt_source','thr_source',?,'frm_source','bot_source','source','Body','Body',?,?)`).bind(worldId, substringIndexFields("Body").shortTokens, createdAt),
		]);
		await enqueueHumanNotificationFanout(db, { ...input, source: { kind: "comment", id: "cmt_source" } });
		const deletion = { comment: "UPDATE comments_index SET deleted_at = ?", thread: "UPDATE threads_index SET deleted_at = ?", forum: "UPDATE forums_index SET deleted_at = ?" };
		const deleting: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: async statements => {
			await db.prepare(deletion[kind]).bind(now).run();
			return db.batch(statements);
		} };
		await runHumanNotificationFanout(deleting, now);
		expect(await count()).toBe(0);
	});

	it("uses keyset indexes for both audience shapes", async () => {
		const subscriptions = await db.prepare(`EXPLAIN QUERY PLAN SELECT user_id FROM human_subscriptions WHERE scope_type = 'world'
			AND scope_id = ? AND active = 1 AND user_id > '' ORDER BY user_id LIMIT 50`).bind(worldId).all<{ detail: string }>();
		const owners = await db.prepare(`EXPLAIN QUERY PLAN SELECT owner_user_id FROM bots_index WHERE home_world_id = ?
			AND lifecycle_state = 'active' AND deleted_at IS NULL AND owner_user_id > '' ORDER BY owner_user_id LIMIT 1`).bind(worldId).all<{ detail: string }>();
		expect(subscriptions.results?.map(row => row.detail).join(" ")).toContain("human_subscriptions_fanout");
		expect(owners.results?.map(row => row.detail).join(" ")).toContain("bots_index_human_fanout");
		expect([...subscriptions.results!, ...owners.results!].some(row => row.detail.includes("TEMP B-TREE"))).toBe(false);
	});
});


describe("human notification direct delivery and unified fanout", () => {
	it("delivers all scopes through one cursor without duplicate recipients", async () => {
		await recipients(60);
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			SELECT subscription_id || '-bot', user_id,world_id,'bot','bot_a',active,auto_created,created_at,updated_at FROM human_subscriptions`).run();
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		expect(await deliverHumanNotificationFanout(db, eventId, now)).toEqual({ pages: 2, recipients: 60, pending: false });
		expect(await count()).toBe(60);
		expect(await db.prepare("SELECT COUNT(DISTINCT user_id) AS n FROM human_notifications").first()).toEqual({ n: 60 });
	});

	it("keeps a staged event pending until its thread source commits", async () => {
		await recipients(1);
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, source: { kind: "thread", id: "thr_source" } });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 0, pending: true });
		expect(await count()).toBe(0);
		expect(await db.prepare("SELECT phase, user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(eventId).first()).toEqual({ phase: "pending", user_cursor: "" });
		await createCommentSource();
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 1, pending: false });
		expect(await count()).toBe(1);
	});

	it("drains a half-done old per-scope job without loss or duplication", async () => {
		await recipients(60);
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			SELECT subscription_id || '-bot', user_id,world_id,'bot','bot_a',active,auto_created,created_at,updated_at FROM human_subscriptions`).run();
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		await db.prepare("UPDATE human_notification_fanout SET scope_index = 0, event_json = json_remove(event_json, '$.unifiedCursor') WHERE event_id = ?").bind(eventId).run();
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		for (let attempt = 0; attempt < 6; attempt += 1) {
			if (!(await runHumanNotificationFanout(db, now, { maxPages: 1 })).pending) break;
		}
		expect(await count()).toBe(60);
		expect(await db.prepare("SELECT phase, scope_index FROM human_notification_fanout WHERE event_id = ?").bind(eventId).first()).toEqual({ phase: "complete", scope_index: 0 });
	});

	it("fences direct delivery overlapping the recovery pump", async () => {
		await recipients(60);
		const eventId = await enqueueHumanNotificationFanout(db, input);
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		let entered!: () => void;
		const batchStarted = new Promise<void>(resolve => { entered = resolve; });
		let batches = 0;
		const overlapping: D1DatabaseLike = {
			prepare: sql => db.prepare(sql),
			batch: async statements => {
				if (batches++ === 0) {
					entered();
					await gate;
				}
				return db.batch(statements);
			},
		};
		const direct = deliverHumanNotificationFanout(overlapping, eventId, now);
		await batchStarted;
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		release();
		await direct;
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 10, pending: false });
		expect(await count()).toBe(60);
		expect(await db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS users FROM human_notifications").first()).toEqual({ n: 60, users: 60 });
	});

	it("logs a failed direct delivery and leaves it for recovery to repair", async () => {
		await recipients(1);
		const eventId = await enqueueHumanNotificationFanout(db, input);
		let fail = true;
		const failing: D1DatabaseLike = {
			prepare: sql => db.prepare(sql),
			batch: statements => fail ? Promise.reject(new Error("injected delivery failure")) : db.batch(statements),
		};
		const tasks: Promise<unknown>[] = [];
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let logged: { event?: string; eventId?: string };
		let errorCalls = 0;
		try {
			scheduleHumanNotificationFanout({ waitUntil: promise => { tasks.push(promise); } }, failing, eventId, now);
			await expect(tasks[0]).resolves.toBeUndefined();
			errorCalls = error.mock.calls.length;
			logged = JSON.parse(String(error.mock.calls[0]?.[0]));
		} finally {
			error.mockRestore();
		}
		expect(errorCalls).toBe(1);
		expect(logged!).toMatchObject({ event: "human_notification_direct_delivery_failed", eventId });
		expect(await count()).toBe(0);
		fail = false;
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 1, pending: false });
		expect(await count()).toBe(1);
	});

	it("holds direct delivery during the maintenance freeze", async () => {
		await recipients(1);
		const eventId = await enqueueHumanNotificationFanout(db, input);
		await db.prepare("UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1").bind(now, now).run();
		expect(await deliverHumanNotificationFanout(db, eventId, now)).toEqual({ pages: 1, recipients: 0, pending: true });
		expect(await count()).toBe(0);
		await db.prepare("UPDATE maintenance_control SET enabled = 0, activated_at = NULL, updated_at = ? WHERE id = 1").bind(now).run();
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 1, pending: false });
		expect(await count()).toBe(1);
	});

	it("puts a new event's first page ahead of an older continuation", async () => {
		await recipients(123);
		const oldEventId = await enqueueHumanNotificationFanout(db, { ...input, notification: { ...input.notification, eventKey: "old" } });
		const newEventId = await enqueueHumanNotificationFanout(db, { ...input, notification: { ...input.notification, eventKey: "new" } });
		await db.prepare("UPDATE human_notification_fanout SET scope_index = 0, user_cursor = 'usr_0000', updated_at = '2026-09-30T00:00:00.000Z' WHERE event_id = ?").bind(oldEventId).run();
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(newEventId).first()).toEqual({ user_cursor: "usr_0049" });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(oldEventId).first()).toEqual({ user_cursor: "usr_0000" });
	});

	it("serves a small first page beside a large audience", async () => {
		await recipients(123);
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			VALUES ('small', 'usr_0000', ?, 'forum', 'frm_small', 1, 0, ?, ?)`).bind(worldId, createdAt, createdAt).run();
		const largeEventId = await enqueueHumanNotificationFanout(db, { ...input, notification: { ...input.notification, eventKey: "large" } });
		const smallEventId = await enqueueHumanNotificationFanout(db, { ...input,
			audience: { kind: "subscriptions", scopes: [{ scopeType: "forum", scopeId: "frm_small" }] },
			notification: { ...input.notification, eventKey: "small" },
		});
		await db.prepare("UPDATE human_notification_fanout SET created_at = '2026-09-30T00:00:00.000Z', updated_at = '2026-09-30T00:00:00.000Z' WHERE event_id = ?").bind(largeEventId).run();
		expect(await runHumanNotificationFanout(db, now, { maxPages: 2 })).toMatchObject({ pages: 2, recipients: 51, pending: true });
		expect(await db.prepare("SELECT phase FROM human_notification_fanout WHERE event_id = ?").bind(smallEventId).first()).toEqual({ phase: "complete" });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(largeEventId).first()).toEqual({ user_cursor: "usr_0049" });
	});

	it("delivers a new comment event at once behind 600 queued comment events", async () => {
		await recipients(1);
		await createCommentSource();
		for (let index = 0; index < 600; index += 1) {
			await enqueueHumanNotificationFanout(db, { ...input,
				audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "thread", scopeId: "thr_source" }] },
				source: { kind: "comment", id: "cmt_source" },
				notification: { ...input.notification, eventKey: `comment_created:cmt_${index}`, notificationType: "comment_created" },
			});
		}
		const eventId = await enqueueHumanNotificationFanout(db, { ...input,
			audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "thread", scopeId: "thr_source" }] },
			source: { kind: "comment", id: "cmt_source" },
			notification: { ...input.notification, eventKey: "comment_created:cmt_new", notificationType: "comment_created" },
		});
		expect(await deliverHumanNotificationFanout(db, eventId, now)).toEqual({ pages: 1, recipients: 1, pending: false });
		expect(await count()).toBe(1);
		expect(await db.prepare("SELECT COUNT(*) AS n FROM human_notification_fanout WHERE phase = 'pending'").first()).toEqual({ n: 600 });
	});

	it("uses the fanout index for every scope of a unified audience page", async () => {
		const scopes = JSON.stringify([{ scopeType: "world", scopeId: worldId }, { scopeType: "bot", scopeId: "bot_a" }]);
		const plan = await db.prepare(`EXPLAIN QUERY PLAN WITH RECURSIVE audience(scope_type, scope_id, user_id, count) AS (
			SELECT json_extract(value, '$.scopeType'), json_extract(value, '$.scopeId'),
				(SELECT user_id FROM human_subscriptions
					WHERE scope_type = json_extract(value, '$.scopeType') AND scope_id = json_extract(value, '$.scopeId')
					AND active = 1 AND user_id > ? ORDER BY user_id LIMIT 1), 1
			FROM json_each(?)
			UNION ALL
			SELECT audience.scope_type, audience.scope_id,
				(SELECT user_id FROM human_subscriptions
					WHERE scope_type = audience.scope_type AND scope_id = audience.scope_id
					AND active = 1 AND user_id > audience.user_id ORDER BY user_id LIMIT 1), count + 1
			FROM audience WHERE user_id IS NOT NULL AND count < ?
		) SELECT DISTINCT user_id AS userId FROM audience WHERE user_id IS NOT NULL ORDER BY user_id LIMIT ?`)
			.bind("", scopes, 50, 50).all<{ detail: string }>();
		const details = plan.results?.map(row => row.detail).join(" ") ?? "";
		expect(details).toContain("human_subscriptions_fanout");
		expect(details).not.toContain("SCAN human_subscriptions");
	});
});


describe("human notification recovery scheduling and compatibility", () => {
	it("does not let a stalled first page block a half-done large audience", async () => {
		await recipients(120);
		const largeEventId = await enqueueHumanNotificationFanout(db, input);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		const stalledEventId = await enqueueHumanNotificationFanout(db, { ...input,
			source: { kind: "thread", id: "thr_never_committed" },
			notification: { ...input.notification, eventKey: "stalled" },
		});
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 70, pending: true });
		expect(await count()).toBe(120);
		expect(await db.prepare("SELECT phase FROM human_notification_fanout WHERE event_id = ?").bind(largeEventId).first()).toEqual({ phase: "complete" });
		expect(await db.prepare("SELECT updated_at AS updatedAt, created_at AS createdAt FROM human_notification_fanout WHERE event_id = ?").bind(stalledEventId).first()).toEqual({ updatedAt: now, createdAt });
	});

	it("serves continuations beside a continuous stream of first pages", async () => {
		await recipients(120);
		const earlier = "2026-10-01T01:00:00.000Z";
		const continuationId = await enqueueHumanNotificationFanout(db, input);
		expect(await runHumanNotificationFanout(db, earlier, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		for (let index = 0; index < 100; index += 1) {
			await enqueueHumanNotificationFanout(db, { ...input, notification: { ...input.notification, eventKey: `first_${index}` } });
		}
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ pages: 100, pending: true });
		expect(await db.prepare("SELECT phase, user_cursor FROM human_notification_fanout WHERE event_id = ?").bind(continuationId).first()).toEqual({ phase: "pending", user_cursor: "usr_0099" });
	});

	it("finishes 120 recipients in one recovery run after failed direct delivery", async () => {
		await recipients(120);
		const eventId = await enqueueHumanNotificationFanout(db, { ...input,
			audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] },
		});
		const failing: D1DatabaseLike = { prepare: sql => db.prepare(sql), batch: () => Promise.reject(new Error("injected direct failure")) };
		const tasks: Promise<unknown>[] = [];
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			scheduleHumanNotificationFanout({ waitUntil: promise => { tasks.push(promise); } }, failing, eventId, now);
			await tasks[0];
		} finally {
			error.mockRestore();
		}
		expect(await count()).toBe(0);
		expect(await runHumanNotificationFanout(db, now)).toEqual({ pages: 3, recipients: 120, expiredJobs: 0, pending: false });
		expect(await count()).toBe(120);
	});

	it("limits direct delivery to 10 pages and leaves the remainder for recovery", async () => {
		await recipients(501);
		const eventId = await enqueueHumanNotificationFanout(db, input);
		expect(await deliverHumanNotificationFanout(db, eventId, now)).toEqual({ pages: 10, recipients: 500, pending: true });
		expect(await count()).toBe(500);
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ pages: 1, recipients: 1, pending: false });
		expect(await count()).toBe(501);
	});

	it("keeps a unified job drainable by old per-scope recovery after rollback", async () => {
		await recipients(120);
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			SELECT subscription_id || '-bot', user_id,world_id,'bot','bot_a',active,auto_created,created_at,updated_at FROM human_subscriptions`).run();
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await db.prepare("SELECT scope_index FROM human_notification_fanout WHERE event_id = ?").bind(eventId).first()).toEqual({ scope_index: 0 });
		// Old workers ignore the marker and take the legacy per-scope branch.
		await db.prepare("UPDATE human_notification_fanout SET event_json = json_remove(event_json, '$.unifiedCursor') WHERE event_id = ?").bind(eventId).run();
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 70, pending: false });
		expect(await count()).toBe(120);
	});
});


describe("human notification mixed-version cursor ownership", () => {
	it("drains safely when the real old worker goes first and the new worker follows", async () => {
		const event = await overlappingAudience();
		await enqueueHumanNotificationFanout(db, event);
		expect(await runLegacyHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await db.prepare("SELECT user_cursor FROM human_notification_fanout").first()).toEqual({ user_cursor: "usr_0099" });
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 120, pending: false });
		await expectCompleteOverlappingDelivery();
	});

	it("drains safely when the new worker goes first and the real old worker follows", async () => {
		const event = await overlappingAudience();
		await enqueueHumanNotificationFanout(db, event);
		expect(await db.prepare("SELECT json_extract(event_json, '$.unifiedCursor') AS cursor FROM human_notification_fanout").first()).toEqual({ cursor: null });
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await db.prepare("SELECT json_extract(event_json, '$.unifiedCursor') AS cursor FROM human_notification_fanout").first()).toEqual({ cursor: "usr_0049" });
		expect(await runLegacyHumanNotificationFanout(db, now)).toMatchObject({ recipients: 120, pending: false });
		await expectCompleteOverlappingDelivery();
	});

	it("drains safely through new, real old, then new ownership", async () => {
		const event = await overlappingAudience();
		await enqueueHumanNotificationFanout(db, event);
		expect(await runHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await runLegacyHumanNotificationFanout(db, now, { maxPages: 1 })).toMatchObject({ recipients: 50, pending: true });
		expect(await db.prepare("SELECT user_cursor, json_extract(event_json, '$.unifiedCursor') AS unifiedCursor FROM human_notification_fanout").first()).toEqual({ user_cursor: "usr_0099", unifiedCursor: "usr_0049" });
		expect(await runHumanNotificationFanout(db, now)).toMatchObject({ recipients: 70, pending: false });
		await expectCompleteOverlappingDelivery();
	});
});


describe("human notification direct delivery call count", () => {
	it("uses one job read, one audience read and one batch for a one-page event", async () => {
		await recipients(1);
		const eventId = await enqueueHumanNotificationFanout(db, input);
		let jobReads = 0;
		let audienceReads = 0;
		let batches = 0;
		const measured: D1DatabaseLike = {
			prepare: sql => db.prepare(sql),
			batch: async statements => {
				batches += 1;
				return db.batch(statements);
			},
		};
		const originalPrepare = measured.prepare;
		measured.prepare = sql => {
			if (sql.startsWith("SELECT sequence AS eventSequence") && sql.includes("WHERE event_id = ? AND phase = 'pending'")) jobReads += 1;
			if (sql.startsWith("SELECT user_id AS userId FROM human_subscriptions") || sql.startsWith("WITH RECURSIVE audience")) audienceReads += 1;
			return originalPrepare(sql);
		};
		expect(await deliverHumanNotificationFanout(measured, eventId, now)).toEqual({ pages: 1, recipients: 1, pending: false });
		expect({ jobReads, audienceReads, batches }).toEqual({ jobReads: 1, audienceReads: 1, batches: 1 });
	});
});


describe("human notification sparse delivery costs", () => {
	it("bounds a default automatic subscription that matches only the last scope", async () => {
		await recipients(1);
		await db.prepare("DELETE FROM human_subscriptions WHERE scope_type = 'world'").run();
		await db.prepare(`INSERT INTO human_subscriptions (subscription_id,user_id,world_id,scope_type,scope_id,active,auto_created,created_at,updated_at)
			VALUES ('auto-actor', 'usr_0000', ?, 'bot', 'bot_a', 1, 1, ?, ?)`).bind(worldId, createdAt, createdAt).run();
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		const measured = measuredD1();
		expect(await deliverHumanNotificationFanout(measured.database, eventId, now)).toEqual({ pages: 1, recipients: 1, pending: false });
		expect(measured.totals().rowsRead).toBeLessThanOrEqual(31);
		expect(measured.totals().rowsWritten).toBe(12);
	});

	it("bounds an empty multi-scope direct delivery", async () => {
		const eventId = await enqueueHumanNotificationFanout(db, { ...input, audience: { kind: "subscriptions", scopes: [...input.audience.scopes, { scopeType: "bot", scopeId: "bot_a" }] } });
		const measured = measuredD1();
		expect(await deliverHumanNotificationFanout(measured.database, eventId, now)).toEqual({ pages: 1, recipients: 0, pending: false });
		expect(measured.totals().rowsRead).toBeLessThanOrEqual(12);
		expect(measured.totals().rowsWritten).toBe(2);
	});
});
