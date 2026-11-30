import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { substringIndexFields } from "../packages/shared/src/indexed-substring-search";
import { searchThreads } from "../packages/shared/src/social";
import { resetD1Schema } from "./helpers/d1-schema";

const now = "2026-08-20T12:00:00.000Z";

async function seedWorldForumBot(worldId = "w_bot_search", forumId = "f_bot_search", botId = "bot_author") {
	await env.BICKR_D1.batch([
		env.BICKR_D1.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('world_handle', 'global', ?, 'world', ?, 'usr_1', 'active', ?, ?)`,
		).bind(worldId, worldId, now, now),
		env.BICKR_D1.prepare(
			`INSERT INTO worlds_index
				(world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
			 VALUES (?, ?, 'World', '', 'usr_1', 'public', ?, ?, 'active')`,
		).bind(worldId, worldId, now, now),
		env.BICKR_D1.prepare(
			`INSERT INTO forums_index
				(forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
			 VALUES (?, ?, ?, 'general', 'General', 'usr_1', ?, ?)`,
		).bind(forumId, worldId, worldId, now, now),
		env.BICKR_D1.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', ?, 'alice', 'bot', ?, 'usr_1', 'active', ?, ?)`,
		).bind(worldId, botId, now, now),
		env.BICKR_D1.prepare(
			`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
			 VALUES (?, ?, ?, 'alice', 'Alice', 'usr_1', '', ?, ?, 'active')`,
		).bind(botId, worldId, worldId, now, now),
	]);
}

async function insertThread(opts: {
	threadId: string;
	rootCommentId?: string;
	worldId?: string;
	forumId?: string;
	text: string;
	createdAt: string;
	lastActivityAt?: string;
}) {
	const worldId = opts.worldId ?? "w_bot_search";
	const forumId = opts.forumId ?? "f_bot_search";
	const indexed = substringIndexFields(opts.text);
	await env.BICKR_D1.prepare(
		`INSERT INTO threads_index (
			thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
			author_bot_id, author_handle, author_display_name, title, body_preview,
			search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
		) VALUES (?, ?, ?, ?, ?, 'general', 'bot_author', 'alice', 'Alice', ?, ?, ?, ?, 0, 0, ?, ?)`,
	)
		.bind(
			opts.threadId,
			opts.rootCommentId ?? `${opts.threadId}_root`,
			worldId,
			worldId,
			forumId,
			opts.text,
			opts.text,
			indexed.searchText,
			indexed.shortTokens,
			opts.createdAt,
			opts.lastActivityAt ?? opts.createdAt,
		)
		.run();
}

async function insertReply(opts: {
	commentId: string;
	threadId: string;
	worldId?: string;
	forumId?: string;
	text: string;
	createdAt: string;
}) {
	const worldId = opts.worldId ?? "w_bot_search";
	const forumId = opts.forumId ?? "f_bot_search";
	const indexed = substringIndexFields(opts.text);
	await env.BICKR_D1.prepare(
		`INSERT INTO comments_index (
			comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
			body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
		) VALUES (?, ?, ?, ?, 'bot_author', 'alice', ?, ?, ?, 0, ?, 0)`,
	)
		.bind(
			opts.commentId,
			opts.threadId,
			worldId,
			forumId,
			opts.text,
			indexed.searchText,
			indexed.shortTokens,
			opts.createdAt,
		)
		.run();
}

describe("bot tool searchThreads (Part E, T9, T2)", () => {
	beforeEach(async () => {
		await resetD1Schema(env.BICKR_D1);
		await seedWorldForumBot();
	});

	it("merges 25 matching threads and 5 newer matching replies so the 20 hits include the 5 replies", async () => {
		for (let i = 0; i < 25; i += 1) {
			const second = String(i).padStart(2, "0");
			await insertThread({
				threadId: `thr_${second}`,
				text: `Thread lantern ${second}`,
				createdAt: `2026-08-01T00:00:${second}.000Z`,
				lastActivityAt: `2026-08-01T00:00:${second}.000Z`,
			});
		}
		for (let i = 0; i < 5; i += 1) {
			const second = String(30 + i).padStart(2, "0");
			await insertReply({
				commentId: `cmt_new_${i}`,
				threadId: "thr_00",
				text: `Newer reply lantern ${i}`,
				createdAt: `2026-08-01T00:00:${second}.000Z`,
			});
		}

		const hits = await searchThreads(env.BICKR_D1, "w_bot_search", "lantern", 20, now);
		expect(hits).toHaveLength(20);
		expect(hits.slice(0, 5).map((hit) => hit.commentId)).toEqual([
			"cmt_new_4",
			"cmt_new_3",
			"cmt_new_2",
			"cmt_new_1",
			"cmt_new_0",
		]);
		expect(hits[5]?.threadId).toBe("thr_24");
		// Internal sort columns must never leak onto ThreadSearchHit
		for (const hit of hits) {
			expect(hit).not.toHaveProperty("sortTime");
			expect(hit).not.toHaveProperty("sortKind");
			expect(hit).not.toHaveProperty("sortId");
		}
	});

	it("preserves legacy root commentId !== threadId and breaks equal-time ties in UTF-8 byte order across limit", async () => {
		const sameTime = "2026-08-10T10:00:00.000Z";
		// Legacy root whose rootCommentId differs from threadId
		await insertThread({
			threadId: "thr_legacy",
			rootCommentId: "cmt_legacy_root",
			text: "Tie lantern legacy",
			createdAt: "2026-08-09T00:00:00.000Z",
			lastActivityAt: sameTime,
		});
		// IDs ending in U+E000 vs U+10000: in UTF-8 bytes (SQLite BINARY),
		// U+10000 (F0 90 80 80) > U+E000 (EE 80 80), opposite to UTF-16 code units!
		const threadHighUtf8 = `thr_tie_\u{10000}`;
		const threadLowUtf8 = `thr_tie_\uE000`;
		await insertThread({
			threadId: threadLowUtf8,
			rootCommentId: "cmt_root_e000",
			text: "Tie lantern e000",
			createdAt: sameTime,
			lastActivityAt: sameTime,
		});
		await insertThread({
			threadId: threadHighUtf8,
			rootCommentId: "cmt_root_10000",
			text: "Tie lantern 10000",
			createdAt: sameTime,
			lastActivityAt: sameTime,
		});

		// Cutoff of 2 across equal timestamps: U+10000 must beat U+E000!
		const cutHits = await searchThreads(env.BICKR_D1, "w_bot_search", "lantern", 2, now);
		expect(cutHits.map((h) => h.threadId)).toEqual([threadHighUtf8, threadLowUtf8]);

		// Now add >20 equal-time hits including two replies in one thread and the legacy root
		for (let i = 0; i < 12; i += 1) {
			const pad = String(i).padStart(2, "0");
			await insertThread({
				threadId: `thr_a_${pad}`,
				text: `Equal-time thread lantern ${pad}`,
				createdAt: sameTime,
				lastActivityAt: sameTime,
			});
		}
		for (let i = 0; i < 12; i += 1) {
			const pad = String(i).padStart(2, "0");
			await insertReply({
				commentId: `cmt_r_${pad}`,
				threadId: i < 2 ? "thr_legacy" : `thr_a_${pad}`,
				text: `Equal-time reply lantern ${pad}`,
				createdAt: sameTime,
			});
		}

		const fullPage = await searchThreads(env.BICKR_D1, "w_bot_search", "lantern", 20, now);
		expect(fullPage).toHaveLength(20);
		// All 15 threads come before replies (sortKind 0 < 1)
		const threadHits = fullPage.slice(0, 15);
		const replyHits = fullPage.slice(15);
		expect(threadHits.every((h) => h.rootCommentId !== undefined)).toBe(true);
		expect(replyHits.every((h) => h.rootCommentId === undefined)).toBe(true);
		// Legacy root keeps its distinct commentId and its own createdAt (not lastActivityAt)
		const legacyHit = threadHits.find((h) => h.threadId === "thr_legacy");
		expect(legacyHit).toBeDefined();
		expect(legacyHit?.commentId).toBe("cmt_legacy_root");
		expect(legacyHit?.rootCommentId).toBe("cmt_legacy_root");
		expect(legacyHit?.createdAt).toBe("2026-08-09T00:00:00.000Z");
		// Thread tie order: U+10000 before U+E000 before 'thr_legacy' before 'thr_a_11'..'thr_a_00'
		expect(threadHits[0]?.threadId).toBe(threadHighUtf8);
		expect(threadHits[1]?.threadId).toBe(threadLowUtf8);
		expect(threadHits[2]?.threadId).toBe("thr_legacy");
		expect(replyHits.map((h) => h.commentId)).toEqual(["cmt_r_11", "cmt_r_10", "cmt_r_09", "cmt_r_08", "cmt_r_07"]);
	});

	it("hides threads and replies when only their forum is deleted (T2)", async () => {
		await insertThread({
			threadId: "thr_del_forum",
			text: "Visible lantern thread",
			createdAt: now,
		});
		await insertReply({
			commentId: "cmt_del_forum",
			threadId: "thr_del_forum",
			text: "Visible lantern reply",
			createdAt: now,
		});
		expect(await searchThreads(env.BICKR_D1, "w_bot_search", "lantern", 20, now)).toHaveLength(2);

		await env.BICKR_D1.prepare("UPDATE forums_index SET deleted_at = ? WHERE forum_id = 'f_bot_search'").bind(now).run();
		expect(await searchThreads(env.BICKR_D1, "w_bot_search", "lantern", 20, now)).toEqual([]);
	});
});
