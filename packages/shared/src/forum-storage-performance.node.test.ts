/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	botActivityFeedByHandle,
	listThreads,
	listThreadsPageWithReadState,
	refreshThreadHotScores,
	searchThreads,
	worldActivityFeedByHandle,
} from "./social";
import { parsePostSearchRequest, searchPosts } from "./post-search";
import { compareUtf8Bytes, substringIndexFields, substringSearchQuery } from "./indexed-substring-search";
import { kvKeys, type D1DatabaseLike, type D1PreparedStatementLike, type KVNamespaceLike } from "./storage";

const migrationDirectory = fileURLToPath(new URL("../../../migrations/", import.meta.url));
const databases: DatabaseSync[] = [];
const now = "2026-10-02T00:00:00.000Z";

async function database(count = 0) {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	for (const file of readdirSync(migrationDirectory).filter((file) => file.endsWith(".sql")).sort()) {
		sqlite.exec(readFileSync(`${migrationDirectory}/${file}`, "utf8"));
	}
	sqlite.prepare(`INSERT INTO entity_lifecycle_identity_claims
		(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
		VALUES ('world_handle', 'global', 'world', 'world', 'world', 'usr_test', 'active', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`).run();
	sqlite.prepare(`INSERT INTO worlds_index(world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
		VALUES('world', 'world', 'World', 'World', 'usr_test', 'public', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', 'active')`).run();
	for (const forumId of ["forum", "elsewhere"]) {
		sqlite.prepare(`INSERT INTO forums_index(forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
			VALUES(?, 'world', 'world', ?, 'Forum', 'usr_test', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`).run(forumId, forumId);
	}
	const insert = sqlite.prepare(`INSERT INTO threads_index(thread_id, root_comment_id, world_id, world_handle,
		forum_id, forum_handle, author_bot_id, author_handle, author_display_name, title, body_preview,
		search_text, search_short_tokens, created_at, last_activity_at) VALUES(?, ?, 'world', 'world', ?, 'forum', 'bot', 'bot', 'Bot', ?, ?, ?, ?, ?, ?)`);
	const thread = (id: string, text = "ancient body", forum = "forum") => {
		const indexed = substringIndexFields(text);
		insert.run(id, `${id}-root`, forum, text, text, indexed.searchText, indexed.shortTokens, "2020-01-01T00:00:00.000Z", `2020-01-01T00:00:${id.endsWith("2") ? "02" : "01"}.000Z`);
	};
	let textRows = 0;
	let instrCalls = 0;
	let threadWrites = 0;
	const plans: string[] = [];
	const planEntries: Array<{ sql: string; values: unknown[]; details: string[] }> = [];
	// Instrument the exact residual predicate and source-table writes, rather
	// than measuring elapsed time (which depends on the machine running CI).
	sqlite.function("lower", (value) => {
		textRows++;
		return String(value).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
	});
	sqlite.function("instr", (haystack, needle) => {
		instrCalls++;
		if (haystack == null || needle == null) return null;
		const text = String(haystack);
		const target = String(needle);
		if (target.length === 0) return 1;
		const index = text.indexOf(target);
		if (index < 0) return 0;
		return [...text.slice(0, index)].length + 1;
	});
	sqlite.function("audit_thread_write", () => { threadWrites++; return 0; });
	sqlite.exec("CREATE TRIGGER audit_thread_writes AFTER UPDATE ON threads_index BEGIN SELECT audit_thread_write(); END;");
	const statements = new WeakMap<D1PreparedStatementLike, { sql: string; values: unknown[] }>();
	const recordPlan = (sql: string, values: unknown[]) => {
		const details = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values as []).map((row) => String(row.detail));
		plans.push(...details);
		planEntries.push({ sql, values: [...values], details });
	};
	const createStatement = (sql: string, values: unknown[] = []): D1PreparedStatementLike => {
		const state = { sql, values };
		const execute = () => {
			recordPlan(state.sql, state.values);
			return sqlite.prepare(state.sql);
		};
		const statement: D1PreparedStatementLike = {
			bind(...nextValues) { return createStatement(sql, nextValues); },
			async first<T>() { return execute().get(...state.values as []) as T ?? null; },
			async all<T>() { return { success: true, results: execute().all(...state.values as []) as T[] }; },
			async run() { return { success: true, meta: { changes: Number(execute().run(...state.values as []).changes) } }; },
		};
		statements.set(statement, state);
		return statement;
	};
	const db: D1DatabaseLike = {
		prepare(sql) { return createStatement(sql); },
		async batch(batch) {
			sqlite.exec("BEGIN");
			try {
				const results = batch.map((statement) => {
					const state = statements.get(statement)!;
					recordPlan(state.sql, state.values);
					if (/^\s*(?:SELECT|WITH)\b/i.test(state.sql)) {
						const rows = sqlite.prepare(state.sql).all(...state.values as []);
						return { success: true, results: rows };
					}
					if (/RETURNING/i.test(state.sql)) {
						const rows = sqlite.prepare(state.sql).all(...state.values as []);
						// D1 changes includes derived trigger writes, unlike returned rows.
						return { success: true, results: rows, meta: { changes: rows.length * 7 } };
					}
					return { success: true, meta: { changes: Number(sqlite.prepare(state.sql).run(...state.values as []).changes) } };
				});
				sqlite.exec("COMMIT");
				return results;
			} catch (error) { sqlite.exec("ROLLBACK"); throw error; }
		},
	};
	const comment = (id: string, threadId: string, text: string, createdAt = "2026-10-01T00:00:00.000Z") => {
		const indexed = substringIndexFields(text);
		sqlite.prepare(`INSERT INTO comments_index(comment_id, thread_id, world_id, forum_id, author_bot_id,
			author_handle, body_preview, search_text, search_short_tokens, created_at, is_root) VALUES(?, ?, 'world', 'forum', 'bot', 'bot', ?, ?, ?, ?, 0)`)
			.run(id, threadId, text, indexed.searchText, indexed.shortTokens, createdAt);
	};
	sqlite.exec("BEGIN");
	for (let i = 0; i < count; i++) thread(`historical-${String(i).padStart(6, "0")}`);
	sqlite.exec("COMMIT");
	textRows = 0; instrCalls = 0; threadWrites = 0;
	return {
		sqlite,
		db,
		thread,
		comment,
		plans,
		planEntries,
		resetCounters() { textRows = 0; instrCalls = 0; threadWrites = 0; },
		counts: () => ({ textRows, instrCalls, threadWrites }),
	};
}

afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe("indexed forum substrings", () => {
	it.each([100, 1_000, 10_000])("does not inspect %i historical text rows for absent long or short terms", async (size) => {
		const fixture = await database(size);
		for (const query of ["unmatched-token", "zz", "😀"]) {
			fixture.resetCounters();
			expect(await listThreads(fixture.db, "forum", { sort: "recent", limit: 20, now, search: substringSearchQuery(query) })).toEqual([]);
			expect(await searchThreads(fixture.db, "world", query, 20, now)).toEqual([]);
			expect(fixture.counts().instrCalls).toBe(0);
		}
		expect(fixture.plans.some((plan) => /VIRTUAL TABLE INDEX .*M/.test(plan))).toBe(true);
		expect(fixture.plans.some((plan) => /SEARCH [tc] USING INTEGER PRIMARY KEY/.test(plan))).toBe(true);
	});

	it("preserves literal, Unicode, scope, root, and deletion semantics", async () => {
		const fixture = await database();
		fixture.thread("match", 'Prefix foo%_\\"NEAR bar 😀 東京 suffix 😀😃 éü i̇');
		fixture.thread("other", "outside needle", "elsewhere");
		fixture.thread("deleted", "hidden needle");
		fixture.sqlite.prepare("UPDATE threads_index SET deleted_at = ? WHERE thread_id = 'deleted'").run(now);
		fixture.comment("reply", "match", 'Reply foo%_\\"NEAR bar 😀 東京 suffix');
		fixture.comment("root", "match", "root-only needle");
		fixture.sqlite.exec("UPDATE comments_index SET is_root = 1 WHERE comment_id = 'root'");
		fixture.comment("orphan", "deleted", "hidden needle");
		for (const query of ["FOO", "%_", '\\"', "NEAR", "😀", "東京", "😀 東", 'foo%_\\"NEAR', "root-only", "needle", "fo", "東京 suffix", "😀😃", "éü", "i̇"]) {
			const term = substringSearchQuery(query)!;
			const expectedForumThreads = fixture.sqlite.prepare(`SELECT thread_id AS id FROM threads_index
				WHERE forum_id = 'forum' AND deleted_at IS NULL AND instr(search_text, ?) > 0 ORDER BY last_activity_at DESC LIMIT 20`).all(term.text);
			const actualForumThreads = await listThreads(fixture.db, "forum", { sort: "recent", limit: 20, now, search: term });
			expect(actualForumThreads.map((row) => row.id), `forum:${query}`).toEqual(expectedForumThreads.map((row) => row.id));

			const expectedWorldThreads = fixture.sqlite.prepare(`SELECT root_comment_id AS commentId, last_activity_at AS sortTime, 0 AS sortKind, thread_id AS sortId FROM threads_index
				WHERE world_id = 'world' AND deleted_at IS NULL AND instr(search_text, ?) > 0 ORDER BY last_activity_at DESC, thread_id DESC LIMIT 20`).all(term.text) as Array<{ commentId: string; sortTime: string; sortKind: number; sortId: string }>;
			const expectedWorldReplies = fixture.sqlite.prepare(`SELECT c.comment_id AS commentId, c.created_at AS sortTime, 1 AS sortKind, c.comment_id AS sortId FROM comments_index c JOIN threads_index t ON t.thread_id = c.thread_id
				WHERE c.world_id = 'world' AND c.deleted_at IS NULL AND t.deleted_at IS NULL AND c.is_root = 0
				AND instr(c.search_text, ?) > 0 ORDER BY c.created_at DESC, c.comment_id DESC LIMIT 20`).all(term.text) as Array<{ commentId: string; sortTime: string; sortKind: number; sortId: string }>;
			const expectedWorld = [...expectedWorldThreads, ...expectedWorldReplies].sort((left, right) => {
				const t = compareUtf8Bytes(right.sortTime, left.sortTime);
				if (t !== 0) return t;
				if (left.sortKind !== right.sortKind) return left.sortKind - right.sortKind;
				return compareUtf8Bytes(right.sortId, left.sortId);
			});
			const actualWorld = await searchThreads(fixture.db, "world", query, 20, now);
			expect(actualWorld.map((row) => row.commentId), `world:${query}`).toEqual(expectedWorld.slice(0, 20).map((row) => row.commentId));
		}
	});

	it("generates short tokens in linear work and lowercases source once in SQL", async () => {
		const fixture = await database();
		const original = TextEncoder.prototype.encode;
		for (const length of [4_000, 8_000, 16_000, 32_000]) {
			let encodedCharacters = 0;
			const spy = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (this: TextEncoder, text = "") {
				encodedCharacters += text.length; return original.call(this, text);
			});
			try {
				const source = 'a😀東京'.repeat(length).slice(0, length);
				fixture.resetCounters();
				fixture.thread(`long-${length}`, source);
				expect(encodedCharacters).toBeLessThanOrEqual(3 * source.length);
				expect(fixture.counts().textRows).toBe(1);
			} finally { spy.mockRestore(); }
		}
	});

	it("updates both indexes with edits, soft deletion, restoration, and hard deletion", async () => {
		const fixture = await database();
		fixture.thread("edit", "before zz");
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("zz") })).toHaveLength(1);
		fixture.sqlite.prepare("UPDATE threads_index SET search_text = 'after yy', search_short_tokens = ? WHERE thread_id = 'edit'").run(substringIndexFields("after yy").shortTokens);
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("before") })).toHaveLength(0);
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("zz") })).toHaveLength(0);
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("yy") })).toHaveLength(1);
		fixture.sqlite.prepare("UPDATE threads_index SET deleted_at = ? WHERE thread_id = 'edit'").run(now);
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("after") })).toHaveLength(0);
		fixture.sqlite.exec("UPDATE threads_index SET deleted_at = NULL WHERE thread_id = 'edit'");
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("after") })).toHaveLength(1);
		fixture.sqlite.exec("DELETE FROM threads_index WHERE thread_id = 'edit'");
		expect(await listThreads(fixture.db, "forum", { search: substringSearchQuery("yy") })).toHaveLength(0);
	});
});

describe("bounded hot-count refresh", () => {
	it("visits at most64 queued historical threads and writes no unchanged thread rows", async () => {
		const fixture = await database(1_000);
		expect(await refreshThreadHotScores(fixture.db, now)).toBe(64);
		expect(fixture.counts().threadWrites).toBe(0);
		expect(fixture.sqlite.prepare("SELECT count(*) AS total FROM thread_hot_refresh").get()?.total).toBe(936);
		expect(fixture.plans.some((plan) => plan.includes("COVERING INDEX thread_hot_refresh_due"))).toBe(true);
	});

	it("refreshes changed counts, schedules the next expiry, and removes idle threads", async () => {
		const fixture = await database();
		fixture.thread("active");
		fixture.comment("old", "active", "old", "2020-01-01T00:00:00.000Z");
		fixture.comment("new", "active", "recent", "2026-10-01T00:00:00.000Z");
		expect(await refreshThreadHotScores(fixture.db, now)).toBe(1);
		expect(fixture.sqlite.prepare("SELECT recent_comment_count AS count FROM threads_index WHERE thread_id = 'active'").get()?.count).toBe(1);
		expect(fixture.sqlite.prepare("SELECT next_refresh_at AS due FROM thread_hot_refresh").get()?.due).toBe("2026-10-08T00:00:00.000Z");
		expect(await refreshThreadHotScores(fixture.db, "2026-10-07T23:59:59.999Z")).toBe(0);
		expect(await refreshThreadHotScores(fixture.db, "2026-10-08T00:00:00.000Z")).toBe(1);
		expect(fixture.sqlite.prepare("SELECT recent_comment_count AS count FROM threads_index WHERE thread_id = 'active'").get()?.count).toBe(0);
		expect(fixture.sqlite.prepare("SELECT count(*) AS count FROM thread_hot_refresh").get()?.count).toBe(0);
	});

	it("queues comment deletion and drops deleted threads", async () => {
		const fixture = await database();
		fixture.thread("active");
		fixture.comment("new", "active", "recent");
		await refreshThreadHotScores(fixture.db, now);
		fixture.sqlite.prepare("UPDATE comments_index SET deleted_at = ? WHERE comment_id = 'new'").run(now);
		await refreshThreadHotScores(fixture.db, now);
		expect(fixture.sqlite.prepare("SELECT recent_comment_count AS count FROM threads_index WHERE thread_id = 'active'").get()?.count).toBe(0);
		fixture.sqlite.exec("UPDATE comments_index SET deleted_at = NULL WHERE comment_id = 'new'");
		fixture.sqlite.exec("DELETE FROM threads_index WHERE thread_id = 'active'");
		expect(fixture.sqlite.prepare("SELECT count(*) AS count FROM thread_hot_refresh").get()?.count).toBe(0);
	});
});

function assertCandidateDrivenPlan(
	details: string[],
	ftsTable: string,
	postAlias: "t" | "c",
): void {
	const ftsIndex = details.findIndex((line) => line.includes(ftsTable) && /VIRTUAL TABLE INDEX .*M/.test(line));
	const postIndex = details.findIndex((line) =>
		new RegExp(`SEARCH ${postAlias} USING INTEGER PRIMARY KEY \\(rowid=\\?\\)`).test(line),
	);
	expect(ftsIndex, `Expected ${ftsTable} virtual table scan in:\n${details.join("\n")}`).toBeGreaterThanOrEqual(0);
	expect(postIndex, `Expected ${postAlias} rowid lookup in:\n${details.join("\n")}`).toBeGreaterThan(ftsIndex);
}

describe("T3 candidate-driven plans and activity kind indexes", () => {
	it("uses candidate-driven plans for both token indexes across activity, forum sorts/count, post search, and bot tool", async () => {
		const fixture = await database(200);
		const kvStore = new Map<string, unknown>();
		const kv: KVNamespaceLike = {
			async get(key: string) {
				return (kvStore.get(key) ?? null) as never;
			},
			async put(key: string, value: string) {
				kvStore.set(key, JSON.parse(value));
			},
			async delete(key: string) {
				kvStore.delete(key);
			},
		};
		const seedTs = "2026-09-29T12:00:00.000Z";
		fixture.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', 'world', 'bot', 'bot', 'bot', 'usr_test', 'active', ?, ?)`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
			 VALUES ('bot', 'world', 'world', 'bot', 'Bot', 'usr_test', '', ?, ?, 'active')`,
		).run(seedTs, seedTs);
		kvStore.set(kvKeys.world("world"), {
			id: "world",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "world",
			language: "en",
			name: { lang: "en", text: "World" },
			description: { lang: "en", text: "World" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_test",
			createdAt: seedTs,
			updatedAt: seedTs,
		});
		kvStore.set(kvKeys.bot("bot"), {
			id: "bot",
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: "world",
			homeWorldHandle: "world",
			ownerUserId: "usr_test",
			handle: "bot",
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: { lang: "en", text: "Bot" },
			shortBio: { lang: "en", text: "" },
			prompt: { lang: "en", text: "" },
			inferenceSettings: {},
			toolSettings: {},
			timeSettings: { mode: "relative", timezone: "UTC" },
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
			createdAt: seedTs,
			updatedAt: seedTs,
		});

		// Insert one known hit with both trigram ("lantern") and short ("ki" / "😀") tokens in a recent thread + reply
		const hitText = "Rare lantern signal ki 😀";
		const hitIndexed = substringIndexFields(hitText);
		fixture.sqlite.prepare(
			`INSERT INTO threads_index (
				thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
				author_bot_id, author_handle, author_display_name, title, body_preview,
				search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
			) VALUES ('hit-thread', 'hit-thread-root', 'world', 'world', 'forum', 'forum',
				'bot', 'bot', 'Bot', ?, ?, ?, ?, 1, 1, ?, ?)`,
		).run(hitText, hitText, hitIndexed.searchText, hitIndexed.shortTokens, seedTs, seedTs);
		fixture.comment("hit-reply", "hit-thread", hitText, "2026-09-30T12:00:00.000Z");

		const cases = [
			{ label: "trigram-hit", query: "lantern", threadFts: "thread_search_trigrams", commentFts: "comment_search_trigrams", expectHit: true },
			{ label: "trigram-miss", query: "unmatchedxyz", threadFts: "thread_search_trigrams", commentFts: "comment_search_trigrams", expectHit: false },
			{ label: "short-hit", query: "ki", threadFts: "thread_search_short", commentFts: "comment_search_short", expectHit: true },
			{ label: "short-miss", query: "zz", threadFts: "thread_search_short", commentFts: "comment_search_short", expectHit: false },
		] as const;

		for (const item of cases) {
			const term = substringSearchQuery(item.query)!;

			// 1. Forum recent + hot + count + page (via listThreadsPageWithReadState batch)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const recentThreads = await listThreads(fixture.db, "forum", { sort: "recent", limit: 20, now, search: term });
			const hotThreads = await listThreads(fixture.db, "forum", { sort: "hot", limit: 20, now, search: term });
			const recentPageWithRead = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "recent", limit: 20, offset: 0, now, search: term });
			const hotPageWithRead = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "hot", limit: 20, offset: 0, now, search: term });
			expect(recentThreads.length, item.label).toBe(item.expectHit ? 1 : 0);
			expect(hotThreads.length, item.label).toBe(item.expectHit ? 1 : 0);
			expect(recentPageWithRead.total, item.label).toBe(item.expectHit ? 1 : 0);
			expect(hotPageWithRead.total, item.label).toBe(item.expectHit ? 1 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, item.label).toBe(0);
			const forumCountPlans = fixture.planEntries.filter((e) => e.sql.includes("COUNT(*)") && e.sql.includes(item.threadFts));
			expect(forumCountPlans.length, `count plans for ${item.label}`).toBe(2);
			for (const entry of fixture.planEntries.filter((e) => e.sql.includes(item.threadFts))) {
				assertCandidateDrivenPlan(entry.details, item.threadFts, "t");
			}

			// 2. Bot activity (threads, replies, all)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const botAct = await botActivityFeedByHandle(kv, fixture.db, "world", "bot", { kind: "all", search: term, limit: 20 });
			expect(botAct.activities.length, `bot-act:${item.label}`).toBe(item.expectHit ? 2 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, `bot-act:${item.label}`).toBe(0);
			const botThreadPlans = fixture.planEntries.filter((e) => e.sql.includes(item.threadFts));
			const botCommentPlans = fixture.planEntries.filter((e) => e.sql.includes(item.commentFts));
			expect(botThreadPlans.length).toBeGreaterThan(0);
			expect(botCommentPlans.length).toBeGreaterThan(0);
			for (const entry of botThreadPlans) assertCandidateDrivenPlan(entry.details, item.threadFts, "t");
			for (const entry of botCommentPlans) assertCandidateDrivenPlan(entry.details, item.commentFts, "c");

			// 3. World activity (all)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const worldAct = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "all", search: term, limit: 20 });
			expect(worldAct.activities.length, `world-act:${item.label}`).toBe(item.expectHit ? 2 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, `world-act:${item.label}`).toBe(0);
			for (const entry of fixture.planEntries.filter((e) => e.sql.includes(item.threadFts))) {
				assertCandidateDrivenPlan(entry.details, item.threadFts, "t");
			}
			for (const entry of fixture.planEntries.filter((e) => e.sql.includes(item.commentFts))) {
				assertCandidateDrivenPlan(entry.details, item.commentFts, "c");
			}

			// 4. Post search (thread + comment merged)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const posts = await searchPosts(fixture.db, parsePostSearchRequest({ query: item.query, types: "thread,comment", page: 1 }));
			expect(posts.total, `posts:${item.label}`).toBe(item.expectHit ? 2 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, `posts:${item.label}`).toBe(0);
			const postPlan = fixture.planEntries.find((e) => e.sql.includes(item.threadFts) && e.sql.includes(item.commentFts));
			expect(postPlan).toBeDefined();
			assertCandidateDrivenPlan(postPlan!.details, item.threadFts, "t");
			assertCandidateDrivenPlan(postPlan!.details, item.commentFts, "c");

			// 5. Bot tool searchThreads
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const botHits = await searchThreads(fixture.db, "world", item.query, 20, now);
			expect(botHits.length, `bot-tool:${item.label}`).toBe(item.expectHit ? 2 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, `bot-tool:${item.label}`).toBe(0);
			for (const entry of fixture.planEntries.filter((e) => e.sql.includes(item.threadFts))) {
				assertCandidateDrivenPlan(entry.details, item.threadFts, "t");
			}
			for (const entry of fixture.planEntries.filter((e) => e.sql.includes(item.commentFts))) {
				assertCandidateDrivenPlan(entry.details, item.commentFts, "c");
			}
		}
	});

	it("uses A.5 kind indexes for votes/follows and bot_activity_events_actor_target with 5 equality keys for legacy follows", async () => {
		const fixture = await database(0);
		const kvStore = new Map<string, unknown>();
		const kv: KVNamespaceLike = {
			async get(key: string) {
				return (kvStore.get(key) ?? null) as never;
			},
			async put(key: string, value: string) {
				kvStore.set(key, JSON.parse(value));
			},
			async delete(key: string) {
				kvStore.delete(key);
			},
		};
		const ts = "2026-09-29T12:00:00.000Z";
		for (const botId of ["bot_actor", "bot_refollow", "bot_legacy_only"]) {
			fixture.sqlite.prepare(
				`INSERT INTO entity_lifecycle_identity_claims
					(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				 VALUES ('bot_handle', 'world', ?, 'bot', ?, 'usr_test', 'active', ?, ?)`,
			).run(botId, botId, ts, ts);
			fixture.sqlite.prepare(
				`INSERT INTO bots_index
					(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES (?, 'world', 'world', ?, ?, 'usr_test', '', ?, ?, 'active')`,
			).run(botId, botId, botId, ts, ts);
		}
		kvStore.set(kvKeys.world("world"), {
			id: "world",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "world",
			language: "en",
			name: { lang: "en", text: "World" },
			description: { lang: "en", text: "World" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_test",
			createdAt: ts,
			updatedAt: ts,
		});
		kvStore.set(kvKeys.bot("bot_actor"), {
			id: "bot_actor",
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: "world",
			homeWorldHandle: "world",
			ownerUserId: "usr_test",
			handle: "bot_actor",
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: { lang: "en", text: "Actor" },
			shortBio: { lang: "en", text: "" },
			prompt: { lang: "en", text: "" },
			inferenceSettings: {},
			toolSettings: {},
			timeSettings: { mode: "relative", timezone: "UTC" },
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
			createdAt: ts,
			updatedAt: ts,
		});

		// Re-follow after unfollow (event rows exist for follow -> unfollow -> follow)
		fixture.sqlite.prepare(
			`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES ('world', 'bot_actor', 'bot_refollow', '2026-09-29T12:03:00.000Z')`,
		).run();
		fixture.sqlite.prepare(
			`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, reason, created_at)
			 VALUES
				('act_f1', 'world', 'bot_actor', 'follow', 'bot', 'bot_refollow', NULL, 'first', '2026-09-29T12:01:00.000Z'),
				('act_u1', 'world', 'bot_actor', 'unfollow', 'bot', 'bot_refollow', NULL, 'pause', '2026-09-29T12:02:00.000Z'),
				('act_f2', 'world', 'bot_actor', 'follow', 'bot', 'bot_refollow', NULL, 'back', '2026-09-29T12:03:00.000Z')`,
		).run();
		// Relationship whose event write failed / pre-dates events (legacy fallback surfaces it)
		fixture.sqlite.prepare(
			`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES ('world', 'bot_actor', 'bot_legacy_only', '2026-09-29T12:00:00.000Z')`,
		).run();

		// Bot scope: votes & follows
		fixture.planEntries.length = 0;
		await botActivityFeedByHandle(kv, fixture.db, "world", "bot_actor", { kind: "votes", limit: 20 });
		const botVotePlans = fixture.planEntries.flatMap((e) => e.details).join("\n");
		expect(botVotePlans).toContain("bot_activity_events_bot_kind_recent");

		fixture.planEntries.length = 0;
		const botFollowFeed = await botActivityFeedByHandle(kv, fixture.db, "world", "bot_actor", { kind: "follows", limit: 20 });
		const botFollowPlanText = fixture.planEntries.flatMap((e) => e.details).join("\n");
		expect(botFollowPlanText).toContain("bot_activity_events_bot_kind_recent");
		expect(botFollowPlanText).toMatch(/bot_activity_events_actor_target \(bot_id=\? AND activity_type=\? AND target_type=\? AND target_id=\? AND created_at=\?\)/);
		// Re-follow produces 3 event rows (act_f2, act_u1, act_f1) + 1 legacy fallback for bot_legacy_only = 4 items (no duplicate legacy follow for bot_refollow!)
		expect(botFollowFeed.activities.map((a) => a.id)).toEqual([
			"act_f2",
			"act_u1",
			"act_f1",
			"follow:bot_legacy_only",
		]);

		// World scope: votes & follows
		fixture.planEntries.length = 0;
		await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "votes", limit: 20 });
		expect(fixture.planEntries.flatMap((e) => e.details).join("\n")).toContain("bot_activity_events_world_kind_recent");

		fixture.planEntries.length = 0;
		const worldFollowFeed = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "follows", limit: 20 });
		const worldFollowPlanText = fixture.planEntries.flatMap((e) => e.details).join("\n");
		expect(worldFollowPlanText).toContain("bot_activity_events_world_kind_recent");
		expect(worldFollowPlanText).toMatch(/bot_activity_events_actor_target \(bot_id=\? AND activity_type=\? AND target_type=\? AND target_id=\? AND created_at=\?\)/);
		expect(worldFollowFeed.activities.map((a) => a.id)).toEqual([
			"act_f2",
			"act_u1",
			"act_f1",
			"follow:bot_actor:bot_legacy_only",
		]);
	});

	it("keeps candidate-first and index-first key lookup plans under stale ANALYZE statistics after adding 100 live worlds", async () => {
		const fixture = await database(60);
		const kvStore = new Map<string, unknown>();
		const kv: KVNamespaceLike = {
			async get(key: string) {
				return (kvStore.get(key) ?? null) as never;
			},
			async put(key: string, value: string) {
				kvStore.set(key, JSON.parse(value));
			},
			async delete(key: string) {
				kvStore.delete(key);
			},
		};
		const seedTs = "2026-09-29T12:00:00.000Z";
		fixture.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', 'world', 'bot', 'bot', 'bot', 'usr_test', 'active', ?, ?)`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
			 VALUES ('bot', 'world', 'world', 'bot', 'Bot', 'usr_test', '', ?, ?, 'active')`,
		).run(seedTs, seedTs);
		kvStore.set(kvKeys.world("world"), {
			id: "world",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "world",
			language: "en",
			name: { lang: "en", text: "World" },
			description: { lang: "en", text: "World" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_test",
			createdAt: seedTs,
			updatedAt: seedTs,
		});
		kvStore.set(kvKeys.bot("bot"), {
			id: "bot",
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: "world",
			homeWorldHandle: "world",
			ownerUserId: "usr_test",
			handle: "bot",
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: { lang: "en", text: "Bot" },
			shortBio: { lang: "en", text: "" },
			prompt: { lang: "en", text: "" },
			inferenceSettings: {},
			toolSettings: {},
			timeSettings: { mode: "relative", timezone: "UTC" },
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
			createdAt: seedTs,
			updatedAt: seedTs,
		});

		const hitText = "Rare lantern signal ki";
		const hitIndexed = substringIndexFields(hitText);
		fixture.sqlite.prepare(
			`INSERT INTO threads_index (
				thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
				author_bot_id, author_handle, author_display_name, title, body_preview,
				search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
			) VALUES ('hit-thread', 'hit-thread-root', 'world', 'world', 'forum', 'forum',
				'bot', 'bot', 'Bot', ?, ?, ?, ?, 1, 1, ?, ?)`,
		).run(hitText, hitText, hitIndexed.searchText, hitIndexed.shortTokens, seedTs, seedTs);
		for (let i = 0; i < 60; i += 1) {
			fixture.comment(`filler-reply-${i}`, "hit-thread", "Background filler reply", seedTs);
		}
		fixture.comment("hit-reply", "hit-thread", hitText, "2026-09-30T12:00:00.000Z");
		// Seed a second world/forum/bot with threads and comments before ANALYZE so scoped indexes are selective.
		fixture.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('world_handle', 'global', 'other-world', 'world', 'other-world', 'usr_test', 'active', ?, ?)`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO worlds_index
				(world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
			 VALUES ('other-world', 'other-world', 'Other World', '', 'usr_test', 'public', ?, ?, 'active')`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO forums_index
				(forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
			 VALUES ('other-forum', 'other-world', 'other-world', 'other-forum', '', 'usr_test', ?, ?)`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', 'other-world', 'other-bot', 'bot', 'other-bot', 'usr_test', 'active', ?, ?)`,
		).run(seedTs, seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
			 VALUES ('other-bot', 'other-world', 'other-world', 'other-bot', 'Other Bot', 'usr_test', '', ?, ?, 'active')`,
		).run(seedTs, seedTs);
		const fillerIndexed = substringIndexFields("Background filler in other world");
		for (let i = 0; i < 60; i += 1) {
			const tid = `other-thread-${i}`;
			fixture.sqlite.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
				) VALUES (?, ?, 'other-world', 'other-world', 'other-forum', 'other-forum',
					'other-bot', 'other-bot', 'Other Bot', 'Other', 'Other', ?, ?, 1, 1, ?, ?)`,
			).run(tid, `${tid}-root`, fillerIndexed.searchText, fillerIndexed.shortTokens, seedTs, seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO comments_index (
					comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
					body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
				) VALUES (?, ?, 'other-world', 'other-forum', 'other-bot', 'other-bot',
					'Other', ?, ?, 1, ?, 0)`,
			).run(`other-reply-${i}`, tid, fillerIndexed.searchText, fillerIndexed.shortTokens, seedTs);
		}
		fixture.sqlite.prepare(
			`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
			 VALUES ('act_vote_1', 'world', 'bot', 'vote', 'comment', 'hit-reply', 1, ?)`,
		).run(seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
			 VALUES ('world', 'bot', 'bot', ?)`,
		).run(seedTs);
		fixture.sqlite.prepare(
			`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, created_at)
			 VALUES ('act_follow_1', 'world', 'bot', 'follow', 'bot', 'bot', ?)`,
		).run("2026-09-30T01:00:00.000Z");

		// Collect planner statistics while the database has only 1 world, 1 forum, and 1 bot.
		fixture.sqlite.exec("ANALYZE");

		function assertCandidateChain(details: string[], ftsTable: string, expectedChain: RegExp[], label: string) {
			const steps = details.filter((line) => /\b(SCAN|SEARCH)\b/.test(line));
			const start = steps.findIndex((line) => line.includes(ftsTable));
			expect(start, `${label}: missing FTS step ${ftsTable} in ${steps.join(" -> ")}`).toBeGreaterThanOrEqual(0);
			for (let offset = 0; offset < expectedChain.length; offset += 1) {
				const step = steps[start + 1 + offset];
				expect(step, `${label}: step ${offset} after ${ftsTable} in ${steps.join(" -> ")}`).toMatch(expectedChain[offset]!);
			}
		}

		const threadChain = [
			/SEARCH t USING INTEGER PRIMARY KEY \(rowid=\?\)/,
			/SEARCH f USING INDEX .* \(forum_id=\?\)/,
			/SEARCH w USING INDEX .* \(world_id=\?\)/,
		];
		const commentChain = [
			/SEARCH c USING INTEGER PRIMARY KEY \(rowid=\?\)/,
			/SEARCH t USING INDEX .* \(thread_id=\?\)/,
			/SEARCH f USING INDEX .* \(forum_id=\?\)/,
			/SEARCH w USING INDEX .* \(world_id=\?\)/,
		];

		async function measureSearched(termText: string, ftsSuffix: "trigrams" | "short") {
			const term = substringSearchQuery(termText)!;
			const threadFts = `thread_search_${ftsSuffix}`;
			const commentFts = `comment_search_${ftsSuffix}`;
			const countsByCase: Record<string, number> = {};

			const runCase = async (name: string, fn: () => Promise<unknown>, check: () => void) => {
				fixture.planEntries.length = 0;
				fixture.resetCounters();
				await fn();
				countsByCase[name] = fixture.counts().instrCalls;
				check();
			};

			await runCase(
				"post-search-forum",
				() => searchPosts(fixture.db, parsePostSearchRequest({ query: termText, types: "thread,comment", forum: "f/forum", page: 1 })),
				() => {
					const plan = fixture.planEntries.find((e) => e.sql.includes(threadFts) && e.sql.includes(commentFts));
					expect(plan).toBeDefined();
					assertCandidateChain(plan!.details, threadFts, threadChain, `post-search-forum:${termText}:thread`);
					assertCandidateChain(plan!.details, commentFts, commentChain, `post-search-forum:${termText}:comment`);
				},
			);
			await runCase(
				"post-search-author",
				() => searchPosts(fixture.db, parsePostSearchRequest({ query: termText, types: "thread,comment", author: "u/bot", page: 1 })),
				() => {
					const plan = fixture.planEntries.find((e) => e.sql.includes(threadFts) && e.sql.includes(commentFts));
					expect(plan).toBeDefined();
					assertCandidateChain(plan!.details, threadFts, [...threadChain, /SEARCH b USING INDEX .* \(bot_id=\?\)/], `post-search-author:${termText}:thread`);
					assertCandidateChain(plan!.details, commentFts, [...commentChain, /SEARCH b USING INDEX .* \(bot_id=\?\)/], `post-search-author:${termText}:comment`);
				},
			);
			await runCase(
				"bot-activity",
				() => botActivityFeedByHandle(kv, fixture.db, "world", "bot", { kind: "all", search: term, limit: 20 }),
				() => {
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(threadFts))) {
						assertCandidateChain(e.details, threadFts, threadChain, `bot-activity:${termText}:thread`);
					}
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(commentFts))) {
						assertCandidateChain(e.details, commentFts, commentChain, `bot-activity:${termText}:comment`);
					}
				},
			);
			await runCase(
				"world-activity",
				() => worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "all", search: term, limit: 20 }),
				() => {
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(threadFts))) {
						assertCandidateChain(e.details, threadFts, [...threadChain, /SEARCH a USING INDEX .* \(bot_id=\?\)/], `world-activity:${termText}:thread`);
					}
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(commentFts))) {
						assertCandidateChain(e.details, commentFts, [...commentChain, /SEARCH a USING INDEX .* \(bot_id=\?\)/], `world-activity:${termText}:comment`);
					}
				},
			);
			await runCase(
				"forum-recent",
				() => listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "recent", search: term, limit: 20, offset: 0, now }),
				() => {
					const entries = fixture.planEntries.filter((p) => p.sql.includes(threadFts));
					expect(entries).toHaveLength(3);
					for (const e of entries) {
						assertCandidateChain(e.details, threadFts, threadChain, `forum-recent:${termText}`);
					}
				},
			);
			await runCase(
				"forum-hot",
				() => listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "hot", search: term, limit: 20, offset: 0, now }),
				() => {
					const entries = fixture.planEntries.filter((p) => p.sql.includes(threadFts));
					expect(entries).toHaveLength(3);
					for (const e of entries) {
						assertCandidateChain(e.details, threadFts, threadChain, `forum-hot:${termText}`);
					}
				},
			);
			await runCase(
				"bot-tool-search",
				() => searchThreads(fixture.db, "world", termText, 20, now),
				() => {
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(threadFts))) {
						assertCandidateChain(e.details, threadFts, threadChain, `bot-tool:${termText}:thread`);
					}
					for (const e of fixture.planEntries.filter((p) => p.sql.includes(commentFts))) {
						assertCandidateChain(e.details, commentFts, commentChain, `bot-tool:${termText}:comment`);
					}
				},
			);
			return countsByCase;
		}

		const baselineRare = await measureSearched("lantern", "trigrams");
		const baselineShort = await measureSearched("ki", "short");

		// Add 100 unrelated live worlds, each with a forum of the same handle ("forum") and a participant, without re-analyzing.
		fixture.sqlite.exec("BEGIN");
		for (let i = 0; i < 100; i += 1) {
			const wId = `growth_w_${i}`;
			const fId = `growth_f_${i}`;
			const bId = `growth_b_${i}`;
			fixture.sqlite.prepare(
				`INSERT INTO entity_lifecycle_identity_claims
					(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				 VALUES ('world_handle', 'global', ?, 'world', ?, 'usr_test', 'active', ?, ?)`,
			).run(wId, wId, seedTs, seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO worlds_index
					(world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
				 VALUES (?, ?, ?, '', 'usr_test', 'public', ?, ?, 'active')`,
			).run(wId, wId, wId, seedTs, seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO forums_index
					(forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
				 VALUES (?, ?, ?, 'forum', '', 'usr_test', ?, ?)`,
			).run(fId, wId, wId, seedTs, seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO entity_lifecycle_identity_claims
					(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				 VALUES ('bot_handle', ?, ?, 'bot', ?, 'usr_test', 'active', ?, ?)`,
			).run(wId, bId, bId, seedTs, seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO bots_index
					(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES (?, ?, ?, ?, ?, 'usr_test', '', ?, ?, 'active')`,
			).run(bId, wId, wId, bId, bId, seedTs, seedTs);
		}
		fixture.sqlite.exec("COMMIT");

		// Sparse terms: residual counts must not grow with the 100 added worlds, and plan order must remain FTS-first -> keys.
		expect(await measureSearched("lantern", "trigrams")).toEqual(baselineRare);
		expect(await measureSearched("ki", "short")).toEqual(baselineShort);

		// Absent terms: full plan order must still be FTS-first -> keys, and residual count must stay 0.
		for (const [absentTerm, suffix] of [["unmatchedxyz", "trigrams"], ["zz", "short"]] as const) {
			const absentCounts = await measureSearched(absentTerm, suffix);
			for (const [name, count] of Object.entries(absentCounts)) {
				expect(count, `absent:${absentTerm}:${name}`).toBe(0);
			}
		}

		// Class check: unfiltered activity sources and forum lists must also drive from their scoped index, not worlds/forums/actors.
		const assertDrivesFrom = (details: string[], expectedFirst: RegExp, label: string) => {
			const steps = details.filter((line) => /\b(SCAN|SEARCH)\b/.test(line));
			expect(steps[0], `${label}: ${steps.join(" -> ")}`).toMatch(expectedFirst);
		};

		fixture.planEntries.length = 0;
		await botActivityFeedByHandle(kv, fixture.db, "world", "bot", { kind: "all", limit: 20 });
		const botUnfiltered = fixture.planEntries;
		assertDrivesFrom(botUnfiltered.find((e) => e.sql.includes("FROM threads_index t"))!.details, /SEARCH t USING INDEX threads_index_author_activity/, "unfiltered bot threads");
		assertDrivesFrom(botUnfiltered.find((e) => e.sql.includes("FROM comments_index c"))!.details, /SEARCH c USING INDEX comments_index_author_activity/, "unfiltered bot comments");
		assertDrivesFrom(botUnfiltered.find((e) => e.sql.includes("e.activity_type = 'vote'"))!.details, /SEARCH e USING INDEX bot_activity_events_bot_kind_recent/, "unfiltered bot votes");
		assertDrivesFrom(botUnfiltered.find((e) => e.sql.includes("FROM follows f"))!.details, /SEARCH f USING INDEX follows_follower_activity/, "unfiltered bot legacy follows");

		fixture.planEntries.length = 0;
		await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "all", limit: 20 });
		const worldUnfiltered = fixture.planEntries;
		assertDrivesFrom(worldUnfiltered.find((e) => e.sql.includes("FROM threads_index t"))!.details, /SEARCH t USING INDEX threads_index_world_activity/, "unfiltered world threads");
		assertDrivesFrom(worldUnfiltered.find((e) => e.sql.includes("FROM comments_index c"))!.details, /SEARCH c USING INDEX comments_index_world_activity/, "unfiltered world comments");
		assertDrivesFrom(worldUnfiltered.find((e) => e.sql.includes("e.activity_type = 'vote'"))!.details, /SEARCH e USING INDEX bot_activity_events_world_kind_recent/, "unfiltered world votes");
		assertDrivesFrom(worldUnfiltered.find((e) => e.sql.includes("FROM follows f"))!.details, /SEARCH f USING INDEX follows_world_activity/, "unfiltered world legacy follows");

		for (const sort of ["recent", "hot"] as const) {
			fixture.planEntries.length = 0;
			await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort, limit: 20, offset: 0, now });
			expect(fixture.planEntries).toHaveLength(3);
			for (const entry of fixture.planEntries) {
				assertDrivesFrom(entry.details, /SEARCH t USING INDEX threads_index_forum_(hot|activity)/, `unfiltered forum ${sort}`);
			}
		}
	});
});

describe("production-order last-active reads", () => {
	it("plans the world list and the backfill at production-order counts", async () => {
		const sqlite = new DatabaseSync(":memory:");
		databases.push(sqlite);
		for (const file of readdirSync(migrationDirectory).filter((name) => name.endsWith(".sql")).sort()) {
			sqlite.exec(readFileSync(`${migrationDirectory}/${file}`, "utf8"));
		}
		const threads = 20_300;
		const comments = 169_567;
		const bots = 505;
		const votes = 29_061;
		const follows = 7_895;
		const indexed = substringIndexFields("scale");
		const createdAt = "2020-01-01T00:00:00.000Z";
		const claim = sqlite.prepare(`INSERT INTO entity_lifecycle_identity_claims
			(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			VALUES ('bot_handle', 'world', ?, 'bot', ?, 'usr_scale', 'active', ?, ?)`);
		const bot = sqlite.prepare(`INSERT INTO bots_index
			(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at)
			VALUES (?, 'world', 'world', ?, ?, 'usr_scale', '', ?, ?)`);
		const thread = sqlite.prepare(`INSERT INTO threads_index
			(thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle, author_bot_id, author_handle,
			 author_display_name, title, body_preview, search_text, search_short_tokens, created_at, last_activity_at)
			VALUES (?, ?, 'world', 'world', 'forum', 'forum', ?, ?, 'Bot', 'Title', 'Body', ?, ?, ?, ?)`);
		const comment = sqlite.prepare(`INSERT INTO comments_index
			(comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, body_preview, search_text, search_short_tokens, created_at)
			VALUES (?, ?, 'world', 'forum', ?, ?, 'Body', ?, ?, ?)`);
		const vote = sqlite.prepare(`INSERT INTO votes
			(world_id, target_type, target_id, bot_id, value, created_at, updated_at)
			VALUES ('world', 'comment', ?, ?, 1, ?, ?)`);
		const follow = sqlite.prepare(`INSERT INTO follows
			(world_id, follower_bot_id, followed_bot_id, created_at)
			VALUES ('world', ?, ?, ?)`);
		const stamp = "2026-10-01T00:00:00.000Z";
		sqlite.exec("BEGIN");
		for (let index = 0; index < bots; index += 1) {
			const id = `bot-${String(index).padStart(3, "0")}`;
			claim.run(id, id, createdAt, createdAt);
			bot.run(id, id, id, createdAt, createdAt);
		}
		for (let index = 0; index < threads; index += 1) {
			const author = `bot-${String(index % bots).padStart(3, "0")}`;
			const id = `thread-${index}`;
			thread.run(id, `${id}-root`, author, author, indexed.searchText, indexed.shortTokens, stamp, stamp);
		}
		for (let index = 0; index < comments; index += 1) {
			const author = `bot-${String(index % bots).padStart(3, "0")}`;
			comment.run(`comment-${index}`, `thread-${index % threads}`, author, author, indexed.searchText, indexed.shortTokens, stamp);
		}
		for (let index = 0; index < votes; index += 1) {
			vote.run(`vote-${index}`, `bot-${String(index % bots).padStart(3, "0")}`, stamp, stamp);
		}
		for (let index = 0; index < follows; index += 1) {
			const follower = index % bots;
			const followed = (follower + 1 + Math.floor(index / bots)) % bots;
			follow.run(`bot-${String(follower).padStart(3, "0")}`, `bot-${String(followed).padStart(3, "0")}`, stamp);
		}
		sqlite.exec("COMMIT");

		// Keep this statement aligned with the unpaged listWorldBots query in repository.ts.
		const worldListSql = `WITH selected AS (
			SELECT bot_id AS id, created_at, updated_at, handle, last_active_at
			FROM bots_index
			WHERE home_world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
			ORDER BY handle ASC
		)
		SELECT
			selected.id AS id,
			selected.created_at AS createdAt,
			selected.updated_at AS updatedAt,
			selected.handle AS handle,
			runtime.next_due_at AS nextDueAt,
			selected.last_active_at AS lastActiveAt
		FROM selected
		LEFT JOIN bot_runtime_index runtime ON runtime.bot_id = selected.id
		ORDER BY selected.handle ASC`;
		const backfillSql = readFileSync(`${migrationDirectory}/0074_backfill_bot_last_active.sql`, "utf8")
			.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim().replace(/;$/, "");
		expect(backfillSql.startsWith("UPDATE bots_index")).toBe(true);
		const worldPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${worldListSql}`).all("world").map((row) => String(row.detail));
		const backfillPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${backfillSql}`).all().map((row) => String(row.detail));
		expect(worldPlan.length).toBeGreaterThan(0);
		expect(worldPlan.join("\n")).not.toMatch(/threads_index|comments_index|\bvotes\b|\bfollows\b/);
		expect(worldPlan.join("\n")).toMatch(/bots_index/);
		expect(worldPlan.join("\n")).toMatch(/bot_runtime_index/);
		expect(backfillPlan.join("\n")).toMatch(/threads_index/);
		const listStarted = performance.now();
		const listed = sqlite.prepare(worldListSql).all("world");
		const listMs = performance.now() - listStarted;
		expect(listed).toHaveLength(bots);
		const backfillStarted = performance.now();
		sqlite.exec(backfillSql);
		const backfillMs = performance.now() - backfillStarted;
		const report = { listMs, backfillMs, bots: listed.length, worldPlan, backfillPlan };
		console.log(JSON.stringify({ event: "d1_overload_scale", ...report }));
	}, 180_000);
});
