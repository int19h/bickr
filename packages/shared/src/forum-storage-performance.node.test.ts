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
			expect((await searchThreads(fixture.db, "world", query, 20, now)).posts).toEqual([]);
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

			const expectedWorldThreads = fixture.sqlite.prepare(`SELECT root_comment_id AS commentId, created_at AS sortTime, 0 AS sortKind, rowid AS sortRowId FROM threads_index
				WHERE world_id = 'world' AND deleted_at IS NULL AND instr(search_text, ?) > 0 ORDER BY created_at DESC, rowid DESC LIMIT 20`).all(term.text) as Array<{ commentId: string; sortTime: string; sortKind: number; sortRowId: number }>;
			const expectedWorldReplies = fixture.sqlite.prepare(`SELECT c.comment_id AS commentId, c.created_at AS sortTime, 1 AS sortKind, c.rowid AS sortRowId FROM comments_index c JOIN threads_index t ON t.thread_id = c.thread_id
				WHERE c.world_id = 'world' AND c.deleted_at IS NULL AND t.deleted_at IS NULL AND c.is_root = 0
				AND instr(c.search_text, ?) > 0 ORDER BY c.created_at DESC, c.rowid DESC LIMIT 20`).all(term.text) as Array<{ commentId: string; sortTime: string; sortKind: number; sortRowId: number }>;
			const expectedWorld = [...expectedWorldThreads, ...expectedWorldReplies].sort((left, right) => {
				const t = compareUtf8Bytes(right.sortTime, left.sortTime);
				if (t !== 0) return t;
				if (left.sortKind !== right.sortKind) return left.sortKind - right.sortKind;
				return right.sortRowId - left.sortRowId;
			});
			const actualWorld = await searchThreads(fixture.db, "world", query, 20, now);
			expect(actualWorld.posts.map((row) => row.commentId), `world:${query}`).toEqual(expectedWorld.slice(0, 20).map((row) => row.commentId));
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

			// 1. Forum recent + hot (via listThreadsPageWithReadState batch; Hot skips FTS and reads only the 7-day window)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const recentThreads = await listThreads(fixture.db, "forum", { sort: "recent", limit: 20, now, search: term });
			const hotThreads = await listThreads(fixture.db, "forum", { sort: "hot", limit: 20, now, search: term });
			const recentPageWithRead = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "recent", limit: 20, now, search: term });
			const hotPageWithRead = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "hot", limit: 20, now, search: term });
			expect(recentThreads.length, item.label).toBe(item.expectHit ? 1 : 0);
			expect(hotThreads.length, item.label).toBe(item.expectHit ? 1 : 0);
			expect(recentPageWithRead.threads.length, item.label).toBe(item.expectHit ? 1 : 0);
			expect(hotPageWithRead.threads.length, item.label).toBe(item.expectHit ? 1 : 0);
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

			// 4. Post search (thread + comment sources in one batch)
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const posts = await searchPosts(fixture.db, parsePostSearchRequest({ query: item.query, world: "world", types: "thread,comment" }));
			expect(posts.results.length, `posts:${item.label}`).toBe(item.expectHit ? 2 : 0);
			if (!item.expectHit) expect(fixture.counts().instrCalls, `posts:${item.label}`).toBe(0);
			const postThreadPlan = fixture.planEntries.find((e) => e.sql.includes(item.threadFts));
			const postCommentPlan = fixture.planEntries.find((e) => e.sql.includes(item.commentFts));
			expect(postThreadPlan).toBeDefined();
			expect(postCommentPlan).toBeDefined();
			assertCandidateDrivenPlan(postThreadPlan!.details, item.threadFts, "t");
			assertCandidateDrivenPlan(postCommentPlan!.details, item.commentFts, "c");

			// 5. Bot tool searchThreads
			fixture.planEntries.length = 0;
			fixture.resetCounters();
			const botHits = await searchThreads(fixture.db, "world", item.query, 20, now);
			expect(botHits.posts.length, `bot-tool:${item.label}`).toBe(item.expectHit ? 2 : 0);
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

	it.each(["no_statistics", "fresh_analyze"] as const)(
		"uses candidate-first, scoped-index, and key-lookup optional joins with %s",
		async (statsMode) => {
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
			fixture.sqlite.prepare(
				`INSERT INTO comments_index (
					comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, parent_comment_id,
					body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
				) VALUES ('hit-reply', 'hit-thread', 'world', 'forum', 'bot', 'bot', 'filler-reply-0',
					?, ?, ?, 1, '2026-09-30T12:00:00.000Z', 0)`,
			).run(hitText, hitIndexed.searchText, hitIndexed.shortTokens);

			// Seed unrelated worlds, forums (including repeated handle "forum"), participants, posts, and read markers.
			const otherIndexed = substringIndexFields("Unrelated archive entry in another world");
			fixture.sqlite.exec("BEGIN");
			for (let i = 0; i < 60; i += 1) {
				const wId = `other_w_${i}`;
				const fId = `other_f_${i}`;
				const bId = `other_b_${i}`;
				const tId = `other_t_${i}`;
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
				fixture.sqlite.prepare(
					`INSERT INTO threads_index (
						thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
						author_bot_id, author_handle, author_display_name, title, body_preview,
						search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
					) VALUES (?, ?, ?, ?, ?, 'forum', ?, ?, ?, 'Other', 'Other', ?, ?, 1, 1, ?, ?)`,
				).run(tId, `${tId}_r`, wId, wId, fId, bId, bId, bId, otherIndexed.searchText, otherIndexed.shortTokens, seedTs, seedTs);
				fixture.sqlite.prepare(
					`INSERT INTO comments_index (
						comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
						body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
					) VALUES (?, ?, ?, ?, ?, ?, 'Other', ?, ?, 1, ?, 0)`,
				).run(`other_c_${i}`, tId, wId, fId, bId, bId, otherIndexed.searchText, otherIndexed.shortTokens, seedTs);
				fixture.sqlite.prepare(
					`INSERT INTO user_forum_reads (user_id, forum_id, seen_through_at, updated_at) VALUES (?, ?, ?, ?)`,
				).run(`usr_other_${i}`, fId, seedTs, seedTs);
				fixture.sqlite.prepare(
					`INSERT INTO user_thread_reads (user_id, thread_id, seen_through_at, updated_at) VALUES (?, ?, ?, ?)`,
				).run(`usr_other_${i}`, tId, seedTs, seedTs);
			}
			fixture.sqlite.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				 VALUES ('act_vote_1', 'world', 'bot', 'vote', 'comment', 'hit-reply', 1, ?)`,
			).run(seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
				 VALUES ('world', 'bot', 'other_b_0', ?)`,
			).run(seedTs);
			fixture.sqlite.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, created_at)
				 VALUES ('act_follow_1', 'world', 'bot', 'follow', 'bot', 'other_b_0', ?)`,
			).run("2026-09-30T01:00:00.000Z");
			fixture.sqlite.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, created_at)
				 VALUES ('act_unfollow_1', 'world', 'bot', 'unfollow', 'bot', 'other_b_0', ?)`,
			).run("2026-09-30T02:00:00.000Z");
			fixture.sqlite.exec("COMMIT");

			if (statsMode === "fresh_analyze") {
				fixture.sqlite.exec("ANALYZE");
				expect(fixture.sqlite.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`).all().length).toBeGreaterThan(0);
			} else {
				expect(fixture.sqlite.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'`).all()).toEqual([]);
			}

			const assertNoTableScans = (details: string[], label: string) => {
				const badScans = details.filter(
					(line) =>
						/\bSCAN\b/.test(line)
						&& !/(?:thread|comment)_search_(?:trigrams|short)|\b(?:matches|total|page|pt|seen|CONSTANT ROW|_probe_\d+|_gate|_candidates|_walk|_walk_eq|_walk_old|_walk_floor|_walk_page|_walk_page_eq|_walk_page_old|_cand_page|_status|_matched|_page|_enriched|_hot_window|_hot_eligible|_hot_page|_out|_empty|_w|_cand|_hw|_p|_st|t|c|e|f)\b|subquery/.test(line),
				);
				expect(badScans, `${statsMode}:${label}: unexpected SCAN in ${details.join(" -> ")}`).toEqual([]);
			};

			const assertHasLookups = (details: string[], patterns: RegExp[], label: string) => {
				for (const pattern of patterns) {
					expect(details.some((line) => pattern.test(line)), `${statsMode}:${label}: missing ${pattern} in ${details.join(" -> ")}`).toBe(true);
				}
			};

			const threadKeyChain = [
				/SEARCH t USING INTEGER PRIMARY KEY \(rowid=\?\)/,
				/SEARCH f USING INDEX .* \(forum_id=\?\)/,
				/SEARCH w USING INDEX .* \(world_id=\?\)/,
			];
			const commentKeyChain = [
				/SEARCH c USING INTEGER PRIMARY KEY \(rowid=\?\)/,
				/SEARCH t USING INDEX .* \(thread_id=\?\)/,
				/SEARCH f USING INDEX .* \(forum_id=\?\)/,
				/SEARCH w USING INDEX .* \(world_id=\?\)/,
			];
			const optionalBotLookup = /SEARCH b USING INDEX .* \(bot_id=\?\) LEFT-JOIN/;
			const optionalParentChain = [
				/SEARCH p USING INDEX .* \(comment_id=\?\) LEFT-JOIN/,
				/SEARCH pb USING INDEX .* \(bot_id=\?\) LEFT-JOIN/,
			];
			const readStateJoinChain = [
				/SEARCH fr USING INDEX .* \(user_id=\? AND forum_id=\?\) LEFT-JOIN/,
				/SEARCH tr USING INDEX .* \(user_id=\? AND thread_id=\?\) LEFT-JOIN/,
				/SEARCH c USING COVERING INDEX comments_index_thread/,
			];

			for (const [termText, ftsSuffix, expectHit] of [
				["lantern", "trigrams", true],
				["ki", "short", true],
				["unmatchedxyz", "trigrams", false],
				["zz", "short", false],
			] as const) {
				const term = substringSearchQuery(termText)!;
				const threadFts = new RegExp(`SCAN thread_search_${ftsSuffix} VIRTUAL TABLE`);
				const commentFts = new RegExp(`SCAN comment_search_${ftsSuffix} VIRTUAL TABLE`);

				// 1. Post search (forum filter & author filter, world required)
				fixture.planEntries.length = 0;
				const postForum = await searchPosts(fixture.db, parsePostSearchRequest({ query: termText, world: "world", types: "thread,comment", forum: "f/forum" }));
				expect(postForum.results.map((r) => r.id)).toEqual(expectHit ? ["comment:hit-reply", "thread:hit-thread"] : []);
				const postForumThreadPlan = fixture.planEntries.find((e) => e.sql.includes(`thread_search_${ftsSuffix}`))!.details;
				const postForumCommentPlan = fixture.planEntries.find((e) => e.sql.includes(`comment_search_${ftsSuffix}`))!.details;
				assertNoTableScans(postForumThreadPlan, `post-search-forum:${termText}:thread`);
				assertHasLookups(postForumThreadPlan, [threadFts, ...threadKeyChain, optionalBotLookup], `post-search-forum:${termText}:thread`);
				assertNoTableScans(postForumCommentPlan, `post-search-forum:${termText}:comment`);
				assertHasLookups(postForumCommentPlan, [commentFts, ...commentKeyChain, optionalBotLookup], `post-search-forum:${termText}:comment`);

				fixture.planEntries.length = 0;
				const postAuthor = await searchPosts(fixture.db, parsePostSearchRequest({ query: termText, world: "world", types: "thread,comment", author: "u/bot" }));
				expect(postAuthor.results.map((r) => r.id)).toEqual(expectHit ? ["comment:hit-reply", "thread:hit-thread"] : []);
				const postAuthorThreadPlan = fixture.planEntries.find((e) => e.sql.includes(`thread_search_${ftsSuffix}`))!.details;
				const postAuthorCommentPlan = fixture.planEntries.find((e) => e.sql.includes(`comment_search_${ftsSuffix}`))!.details;
				assertNoTableScans(postAuthorThreadPlan, `post-search-author:${termText}:thread`);
				assertHasLookups(postAuthorThreadPlan, [threadFts, ...threadKeyChain, /SEARCH b USING INDEX .* \(bot_id=\?\)/], `post-search-author:${termText}:thread`);
				assertNoTableScans(postAuthorCommentPlan, `post-search-author:${termText}:comment`);
				assertHasLookups(postAuthorCommentPlan, [commentFts, ...commentKeyChain, /SEARCH b USING INDEX .* \(bot_id=\?\)/], `post-search-author:${termText}:comment`);

				// 2. Bot & world activity (searched)
				fixture.planEntries.length = 0;
				const botSearched = await botActivityFeedByHandle(kv, fixture.db, "world", "bot", { kind: "all", search: term, limit: 20 });
				expect(botSearched.activities.map((a) => a.id)).toEqual(expectHit ? ["comment:hit-reply", "thread:hit-thread"] : []);
				for (const e of fixture.planEntries.filter((p) => p.sql.includes(`thread_search_${ftsSuffix}`))) {
					assertNoTableScans(e.details, `bot-act:${termText}:thread`);
					assertHasLookups(e.details, [threadFts, ...threadKeyChain], `bot-act:${termText}:thread`);
				}
				for (const e of fixture.planEntries.filter((p) => p.sql.includes(`comment_search_${ftsSuffix}`))) {
					assertNoTableScans(e.details, `bot-act:${termText}:comment`);
					assertHasLookups(e.details, [commentFts, ...commentKeyChain, ...optionalParentChain], `bot-act:${termText}:comment`);
				}

				fixture.planEntries.length = 0;
				const worldSearched = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "all", search: term, limit: 20 });
				expect(worldSearched.activities.map((a) => a.id)).toEqual(expectHit ? ["comment:hit-reply", "thread:hit-thread"] : []);
				for (const e of fixture.planEntries.filter((p) => p.sql.includes(`thread_search_${ftsSuffix}`))) {
					assertNoTableScans(e.details, `world-act:${termText}:thread`);
					assertHasLookups(e.details, [threadFts, ...threadKeyChain, /SEARCH a USING INDEX .* \(bot_id=\?\)/], `world-act:${termText}:thread`);
				}
				for (const e of fixture.planEntries.filter((p) => p.sql.includes(`comment_search_${ftsSuffix}`))) {
					assertNoTableScans(e.details, `world-act:${termText}:comment`);
					assertHasLookups(e.details, [commentFts, ...commentKeyChain, /SEARCH a USING INDEX .* \(bot_id=\?\)/, ...optionalParentChain], `world-act:${termText}:comment`);
				}

				// 3. Forum list and read state (searched, recent + hot; no count statement; Hot skips FTS)
				for (const sort of ["recent", "hot"] as const) {
					fixture.planEntries.length = 0;
					const pageRes = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort, search: term, limit: 20, now });
					expect(pageRes.threads.map((t) => t.id)).toEqual(expectHit ? ["hit-thread"] : []);
					expect(fixture.planEntries).toHaveLength(2);
					const [pagePlan, readPlan] = fixture.planEntries.map((e) => e.details);
					assertNoTableScans(pagePlan!, `forum-page:${sort}:${termText}`);
					assertNoTableScans(readPlan!, `forum-read:${sort}:${termText}`);
					if (sort === "recent") {
						assertHasLookups(pagePlan!, [threadFts, ...threadKeyChain, optionalBotLookup], `forum-page:${sort}:${termText}`);
						assertHasLookups(readPlan!, [threadFts, ...threadKeyChain, ...readStateJoinChain], `forum-read:${sort}:${termText}`);
					} else {
						// Hot skips FTS and uses the materialized threads_index_forum_activity window.
						expect(pagePlan!.some((d) => /thread_search_/.test(d))).toBe(false);
						assertHasLookups(pagePlan!, [/COVERING INDEX threads_index_forum_activity/, ...threadKeyChain, optionalBotLookup], `forum-page:${sort}:${termText}`);
						assertHasLookups(readPlan!, [/COVERING INDEX threads_index_forum_activity/, ...threadKeyChain, ...readStateJoinChain], `forum-read:${sort}:${termText}`);
					}
				}

				// 4. Bot tool searchThreads (thread + comment arms)
				fixture.planEntries.length = 0;
				const botHits = await searchThreads(fixture.db, "world", termText, 20, now);
				expect(botHits.posts.map((h) => h.commentId)).toEqual(expectHit ? ["hit-reply", "hit-thread-root"] : []);
				expect(fixture.planEntries).toHaveLength(2);
				assertNoTableScans(fixture.planEntries[0]!.details, `bot-tool:${termText}:thread`);
				assertHasLookups(fixture.planEntries[0]!.details, [threadFts, ...threadKeyChain, optionalBotLookup], `bot-tool:${termText}:thread`);
				assertNoTableScans(fixture.planEntries[1]!.details, `bot-tool:${termText}:comment`);
				assertHasLookups(fixture.planEntries[1]!.details, [commentFts, ...commentKeyChain, optionalBotLookup], `bot-tool:${termText}:comment`);
			}

			// 5. Unfiltered activity feeds (bot & world, including follow/unfollow events) and unfiltered forum lists (recent & hot)
			const assertNoBloomOrRawSort = (entry: { sql: string; values: unknown[]; details: string[] }, label: string) => {
				expect(entry.details.some((d) => d.includes("BLOOM FILTER")), `${statsMode}:${label}: BLOOM FILTER in ${entry.details.join(" -> ")}`).toBe(false);
				const planRows = fixture.sqlite
					.prepare(`EXPLAIN QUERY PLAN ${entry.sql}`)
					.all(...(entry.values as []))
					.map((row) => ({ id: Number(row.id), parent: Number(row.parent), detail: String(row.detail) }));
				const walkNode = planRows.find((r) => r.detail === "MATERIALIZE _walk" || r.detail === "MATERIALIZE _hot_window");
				expect(walkNode, `${statsMode}:${label}: missing _walk/_hot_window`).toBeDefined();
				const walkChildren = planRows.filter((r) => r.parent === walkNode!.id).map((r) => r.detail);
				expect(walkChildren.some((d) => d.includes("USE TEMP B-TREE")), `${statsMode}:${label}: sort before raw limit`).toBe(false);
				const opcodes = fixture.sqlite
					.prepare(`EXPLAIN ${entry.sql}`)
					.all(...(entry.values as []))
					.map((row) => String(row.opcode));
				expect(
					opcodes.filter((op) => op === "FilterAdd" || op === "Filter" || op === "OpenAutoindex"),
					`${statsMode}:${label}: forbidden Bloom/autoindex bytecode opcodes`,
				).toEqual([]);
			};

			fixture.planEntries.length = 0;
			const botAll = await botActivityFeedByHandle(kv, fixture.db, "world", "bot", { kind: "all", limit: 20 });
			expect(botAll.activities.map((a) => a.id)).toContain("act_follow_1");
			expect(botAll.activities.map((a) => a.id)).toContain("act_unfollow_1");
			const botThreadEntry = fixture.planEntries.find((e) => e.sql.includes("FROM threads_index INDEXED BY threads_index_author_activity"))!;
			const botCommentEntry = fixture.planEntries.find((e) => e.sql.includes("FROM comments_index INDEXED BY comments_index_author_activity"))!;
			const botVoteEntry = fixture.planEntries.find((e) => e.sql.includes("activity_type = 'vote'"))!;
			const botLegacyFollowEntry = fixture.planEntries.find((e) => e.sql.includes("FROM follows INDEXED BY follows_follower_activity"))!;
			const botFollowEventEntry = fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_bot_kind_recent") && e.values[1] === "follow")!;
			const botUnfollowEventEntry = fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_bot_kind_recent") && e.values[1] === "unfollow")!;
			for (const [label, entry] of [
				["unfiltered-bot-thread", botThreadEntry],
				["unfiltered-bot-comment", botCommentEntry],
				["unfiltered-bot-vote", botVoteEntry],
				["unfiltered-bot-legacy-follow", botLegacyFollowEntry],
				["unfiltered-bot-follow-event", botFollowEventEntry],
				["unfiltered-bot-unfollow-event", botUnfollowEventEntry],
			] as const) {
				assertNoTableScans(entry.details, label);
				assertNoBloomOrRawSort(entry, label);
			}
			assertHasLookups(botThreadEntry.details, [/COVERING INDEX threads_index_author_activity/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/], "unfiltered-bot-thread");
			assertHasLookups(botCommentEntry.details, [/COVERING INDEX comments_index_author_activity/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, ...optionalParentChain], "unfiltered-bot-comment");
			assertHasLookups(botVoteEntry.details, [/COVERING INDEX bot_activity_events_bot_kind_recent/, /SEARCH c USING INDEX .* \(comment_id=\?\)/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH tb USING INDEX .* \(bot_id=\?\) LEFT-JOIN/], "unfiltered-bot-vote");
			assertHasLookups(botLegacyFollowEntry.details, [/COVERING INDEX follows_follower_activity/, /SEARCH existing_event USING COVERING INDEX bot_activity_events_actor_target/, /SEARCH b USING INDEX .* \(bot_id=\?\)/], "unfiltered-bot-legacy-follow");
			assertHasLookups(botFollowEventEntry.details, [/COVERING INDEX bot_activity_events_bot_kind_recent/, /SEARCH b USING INDEX .* \(bot_id=\?\)/], "unfiltered-bot-follow-event");
			assertHasLookups(botUnfollowEventEntry.details, [/COVERING INDEX bot_activity_events_bot_kind_recent/, /SEARCH b USING INDEX .* \(bot_id=\?\)/], "unfiltered-bot-unfollow-event");

			fixture.planEntries.length = 0;
			const worldAll = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "all", limit: 20 });
			expect(worldAll.activities.map((a) => a.id)).toContain("act_follow_1");
			expect(worldAll.activities.map((a) => a.id)).toContain("act_unfollow_1");
			const worldThreadEntry = fixture.planEntries.find((e) => e.sql.includes("FROM threads_index INDEXED BY threads_index_world_activity"))!;
			const worldCommentEntry = fixture.planEntries.find((e) => e.sql.includes("FROM comments_index INDEXED BY comments_index_world_activity"))!;
			const worldVoteEntry = fixture.planEntries.find((e) => e.sql.includes("activity_type = 'vote'"))!;
			const worldLegacyFollowEntry = fixture.planEntries.find((e) => e.sql.includes("FROM follows INDEXED BY follows_world_activity"))!;
			const worldFollowEventEntry = fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_world_kind_recent") && e.values[1] === "follow")!;
			const worldUnfollowEventEntry = fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_world_kind_recent") && e.values[1] === "unfollow")!;
			for (const [label, entry] of [
				["unfiltered-world-thread", worldThreadEntry],
				["unfiltered-world-comment", worldCommentEntry],
				["unfiltered-world-vote", worldVoteEntry],
				["unfiltered-world-legacy-follow", worldLegacyFollowEntry],
				["unfiltered-world-follow-event", worldFollowEventEntry],
				["unfiltered-world-unfollow-event", worldUnfollowEventEntry],
			] as const) {
				assertNoTableScans(entry.details, label);
				assertNoBloomOrRawSort(entry, label);
			}
			assertHasLookups(worldThreadEntry.details, [/COVERING INDEX threads_index_world_activity/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], "unfiltered-world-thread");
			assertHasLookups(worldCommentEntry.details, [/COVERING INDEX comments_index_world_activity/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/, ...optionalParentChain], "unfiltered-world-comment");
			assertHasLookups(worldVoteEntry.details, [/COVERING INDEX bot_activity_events_world_kind_recent/, /SEARCH c USING INDEX .* \(comment_id=\?\)/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/, /SEARCH tb USING INDEX .* \(bot_id=\?\) LEFT-JOIN/], "unfiltered-world-vote");
			assertHasLookups(worldLegacyFollowEntry.details, [/COVERING INDEX follows_world_activity/, /SEARCH existing_event USING COVERING INDEX bot_activity_events_actor_target/, /SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], "unfiltered-world-legacy-follow");
			assertHasLookups(worldFollowEventEntry.details, [/COVERING INDEX bot_activity_events_world_kind_recent/, /SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], "unfiltered-world-follow-event");
			assertHasLookups(worldUnfollowEventEntry.details, [/COVERING INDEX bot_activity_events_world_kind_recent/, /SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], "unfiltered-world-unfollow-event");

			for (const sort of ["recent", "hot"] as const) {
				fixture.planEntries.length = 0;
				const pageRes = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort, limit: 20, now });
				expect(pageRes.threads.length).toBeGreaterThan(0);
				expect(fixture.planEntries).toHaveLength(2);
				const [pagePlan, readPlan] = fixture.planEntries.map((e) => e.details);
				assertNoTableScans(pagePlan!, `unfiltered-forum-page:${sort}`);
				assertHasLookups(pagePlan!, [/COVERING INDEX threads_index_forum_activity/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, optionalBotLookup], `unfiltered-forum-page:${sort}`);
				assertNoTableScans(readPlan!, `unfiltered-forum-read:${sort}`);
				assertHasLookups(readPlan!, [/COVERING INDEX threads_index_forum_activity/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, ...readStateJoinChain], `unfiltered-forum-read:${sort}`);
			}
		},
	);

	it("keeps pinned scope-and-time indexes, early LIMIT termination, and zero Bloom filters under fresh ANALYZE on busy worlds, participants, and skewed events", async () => {
		const isoAt = (offsetSeconds: number) => new Date(Date.UTC(2026, 10, 20) + offsetSeconds * 1000).toISOString();
		const seedTs = "2026-11-29T12:00:00.000Z";
		const indexed = substringIndexFields("activity body");

		const createBusyFixture = async () => {
			const fixture = await database(0);
			fixture.sqlite.exec("DELETE FROM threads_index; DELETE FROM comments_index; DELETE FROM bot_activity_events; DELETE FROM follows;");
			let evalCalls = 0;
			fixture.sqlite.function("count_eval", { deterministic: false }, (value) => {
				evalCalls += 1;
				return value;
			});
			const makeKv = (botIds: string[]) => {
				const kvStore = new Map<string, unknown>();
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
				for (const botId of botIds) {
					kvStore.set(kvKeys.bot(botId), {
						id: botId,
						type: "bot",
						schemaVersion: 1,
						revision: 1,
						homeWorldId: "world",
						homeWorldHandle: "world",
						ownerUserId: "usr_test",
						handle: botId,
						language: "en",
						includeLanguageInSystemPrompt: false,
						displayName: { lang: "en", text: botId },
						shortBio: { lang: "en", text: "" },
						prompt: { lang: "en", text: "" },
						tick: { enabled: false, intervalMinutes: 60 },
						toolSettings: {},
						createdAt: seedTs,
						updatedAt: seedTs,
					});
				}
				return {
					async get(key: string, type?: string | { type?: string }) {
						const value = kvStore.get(key);
						if (value === undefined) return null;
						const wantsJson = type === "json" || (typeof type === "object" && type !== null && type.type === "json");
						return wantsJson ? value : JSON.stringify(value);
					},
				} as unknown as KVNamespaceLike;
			};
			const assertBoundedSource = (
				entry: { sql: string; values: unknown[]; details: string[] },
				expectedIndex: string,
				expectedJoinRegexes: RegExp[],
				maxEvaluatedRows: number,
				label: string,
			) => {
				expect(entry.details.some((d) => d.includes(`COVERING INDEX ${expectedIndex}`)), `${label}: expected COVERING INDEX ${expectedIndex} in ${entry.details.join(" -> ")}`).toBe(true);
				expect(entry.details.some((d) => d.includes("BLOOM FILTER")), `${label}: unexpected BLOOM FILTER in ${entry.details.join(" -> ")}`).toBe(false);
				for (const regex of expectedJoinRegexes) {
					expect(entry.details.some((d) => regex.test(d)), `${label}: missing ${regex} in ${entry.details.join(" -> ")}`).toBe(true);
				}
				const planRows = fixture.sqlite
					.prepare(`EXPLAIN QUERY PLAN ${entry.sql}`)
					.all(...(entry.values as []))
					.map((row) => ({ id: Number(row.id), parent: Number(row.parent), detail: String(row.detail) }));
				const walkNode = planRows.find((r) => r.detail === "MATERIALIZE _walk");
				expect(walkNode, `${label}: missing _walk`).toBeDefined();
				const walkChildren = planRows.filter((r) => r.parent === walkNode!.id).map((r) => r.detail);
				expect(walkChildren.some((d) => d.includes("USE TEMP B-TREE")), `${label}: sort before raw limit`).toBe(false);
				const pageNode = planRows.find((r) => r.detail === "MATERIALIZE _page");
				expect(pageNode, `${label}: missing _page`).toBeDefined();
				const pageChildren = planRows.filter((r) => r.parent === pageNode!.id).map((r) => r.detail);
				expect(pageChildren.some((d) => d.includes("USE TEMP B-TREE")), `${label}: unexpected sort in single-range _page`).toBe(false);
				const opcodes = fixture.sqlite
					.prepare(`EXPLAIN ${entry.sql}`)
					.all(...(entry.values as []))
					.map((row) => String(row.opcode));
				expect(
					opcodes.filter((op) => op === "FilterAdd" || op === "Filter" || op === "OpenAutoindex"),
					`${label}: forbidden Bloom/autoindex bytecode opcodes`,
				).toEqual([]);
				// Measure actual rows entering _page projection via count_eval(1) on the
				// exact production SQL (confirming the plan is unchanged and stops at limit + 1).
				const instrumentedSql = entry.sql.replace(/_page AS MATERIALIZED \(\s*SELECT\b/i, "_page AS MATERIALIZED (SELECT count_eval(1) AS __eval,");
				const instrumentedPlan = fixture.sqlite
					.prepare(`EXPLAIN QUERY PLAN ${instrumentedSql}`)
					.all(...(entry.values as []))
					.map((row) => String(row.detail));
				expect(instrumentedPlan, `${label}: instrumented plan drifted`).toEqual(entry.details);
				evalCalls = 0;
				const rows = fixture.sqlite.prepare(instrumentedSql).all(...(entry.values as []));
				expect(rows.length, `${label}: LIMIT row count`).toBeGreaterThan(0);
				expect(evalCalls, `${label}: evaluated rows should match early LIMIT termination`).toBeLessThanOrEqual(maxEvaluatedRows);
			};
			return { fixture, makeKv, assertBoundedSource };
		};

		// 1. Busy world: 4,000 participants, 4,000 threads, 4,000 replies, 4,000 legacy follows, distinct timestamps, fresh ANALYZE
		{
			const { fixture, assertBoundedSource } = await createBusyFixture();
			fixture.sqlite.exec("BEGIN");
			const insClaim = fixture.sqlite.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				VALUES ('bot_handle', 'world', ?, 'bot', ?, 'usr_test', 'active', ?, ?)`);
			const insBot = fixture.sqlite.prepare(`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				VALUES (?, 'world', 'world', ?, ?, 'usr_test', '', ?, ?, 'active')`);
			const insThread = fixture.sqlite.prepare(`INSERT INTO threads_index
				(thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle, author_bot_id, author_handle,
				 author_display_name, title, body_preview, search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at)
				VALUES (?, ?, 'world', 'world', 'forum', 'forum', ?, ?, ?, 'Title', 'Body', ?, ?, 1, 1, ?, ?)`);
			const insComment = fixture.sqlite.prepare(`INSERT INTO comments_index
				(comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, body_preview, search_text, search_short_tokens, vote_score, created_at, is_root)
				VALUES (?, ?, 'world', 'forum', ?, ?, 'Reply', ?, ?, 0, ?, 0)`);
			const insFollow = fixture.sqlite.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES ('world', ?, ?, ?)`);
			for (let i = 0; i < 4000; i += 1) {
				const botId = `bw-${String(i).padStart(4, "0")}`;
				const threadId = `thread-${String(i).padStart(4, "0")}`;
				const replyId = `reply-${String(i).padStart(4, "0")}`;
				const tTs = isoAt(2 * i);
				const rTs = isoAt(2 * i + 1);
				insClaim.run(botId, botId, seedTs, seedTs);
				insBot.run(botId, botId, botId, seedTs, seedTs);
				insThread.run(threadId, `${threadId}-root`, botId, botId, botId, indexed.searchText, indexed.shortTokens, tTs, rTs);
				insComment.run(replyId, threadId, botId, botId, indexed.searchText, indexed.shortTokens, rTs);
				insFollow.run(botId, `bw-${String((i + 1) % 4000).padStart(4, "0")}`, tTs);
			}
			fixture.sqlite.exec("COMMIT");
			fixture.sqlite.exec("ANALYZE");

			const expectedTop10Threads = Array.from({ length: 10 }, (_, k) => `thread:thread-${String(3999 - k).padStart(4, "0")}`);
			const expectedTop10Replies = Array.from({ length: 10 }, (_, k) => `comment:reply-${String(3999 - k).padStart(4, "0")}`);
			const expectedTop10Follows = Array.from({ length: 10 }, (_, k) => {
				const idx = 3999 - k;
				return `follow:bw-${String(idx).padStart(4, "0")}:bw-${String((idx + 1) % 4000).padStart(4, "0")}`;
			});

			fixture.planEntries.length = 0;
			const wThreads = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "threads", limit: 10 });
			expect(wThreads.nextCursor).not.toBeNull();
			expect(wThreads.activities.map((a) => a.id)).toEqual(expectedTop10Threads);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM threads_index INDEXED BY threads_index_world_activity"))!, "threads_index_world_activity", [/SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "busy-world-threads");

			fixture.planEntries.length = 0;
			const wReplies = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "replies", limit: 10 });
			expect(wReplies.nextCursor).not.toBeNull();
			expect(wReplies.activities.map((a) => a.id)).toEqual(expectedTop10Replies);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM comments_index INDEXED BY comments_index_world_activity"))!, "comments_index_world_activity", [/SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "busy-world-replies");

			fixture.planEntries.length = 0;
			const wFollows = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "follows", limit: 10 });
			expect(wFollows.nextCursor).not.toBeNull();
			expect(wFollows.activities.map((a) => a.id)).toEqual(expectedTop10Follows);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM follows INDEXED BY follows_world_activity"))!, "follows_world_activity", [/SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "busy-world-legacy-follows");

			fixture.planEntries.length = 0;
			const fRecent = await listThreadsPageWithReadState(fixture.db, "forum", "usr_test", { sort: "recent", limit: 10, now: seedTs });
			expect(fRecent.threads.map((t) => t.id)).toEqual(Array.from({ length: 10 }, (_, k) => `thread-${String(3999 - k).padStart(4, "0")}`));
			expect(fixture.planEntries).toHaveLength(2);
			assertBoundedSource(fixture.planEntries[0]!, "threads_index_forum_activity", [/SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH b USING INDEX .* \(bot_id=\?\) LEFT-JOIN/], 12, "busy-forum-recent-page");
			expect(fixture.planEntries[1]!.details.some((d) => d.includes("COVERING INDEX threads_index_forum_activity"))).toBe(true);
			expect(fixture.planEntries[1]!.details.some((d) => d.includes("BLOOM FILTER"))).toBe(false);
			expect(
				fixture.sqlite.prepare(`EXPLAIN ${fixture.planEntries[1]!.sql}`).all(...(fixture.planEntries[1]!.values as []))
					.map((row) => String(row.opcode))
					.filter((op) => op === "FilterAdd" || op === "Filter" || op === "OpenAutoindex"),
			).toEqual([]);
		}

		// 2. Busy single participant: one author owns all 4,000 threads, 4,000 replies, and 3,999 legacy follows, distinct timestamps, fresh ANALYZE
		{
			const { fixture, makeKv, assertBoundedSource } = await createBusyFixture();
			fixture.sqlite.exec("BEGIN");
			const insClaim = fixture.sqlite.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				VALUES ('bot_handle', 'world', ?, 'bot', ?, 'usr_test', 'active', ?, ?)`);
			const insBot = fixture.sqlite.prepare(`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				VALUES (?, 'world', 'world', ?, ?, 'usr_test', '', ?, ?, 'active')`);
			const insThread = fixture.sqlite.prepare(`INSERT INTO threads_index
				(thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle, author_bot_id, author_handle,
				 author_display_name, title, body_preview, search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at)
				VALUES (?, ?, 'world', 'world', 'forum', 'forum', 'solo-0000', 'solo-0000', 'solo-0000', 'Title', 'Body', ?, ?, 1, 1, ?, ?)`);
			const insComment = fixture.sqlite.prepare(`INSERT INTO comments_index
				(comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, body_preview, search_text, search_short_tokens, vote_score, created_at, is_root)
				VALUES (?, ?, 'world', 'forum', 'solo-0000', 'solo-0000', 'Reply', ?, ?, 0, ?, 0)`);
			const insFollow = fixture.sqlite.prepare(`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES ('world', 'solo-0000', ?, ?)`);
			for (let i = 0; i < 4000; i += 1) {
				const botId = `solo-${String(i).padStart(4, "0")}`;
				const threadId = `sthread-${String(i).padStart(4, "0")}`;
				const replyId = `sreply-${String(i).padStart(4, "0")}`;
				const tTs = isoAt(2 * i);
				const rTs = isoAt(2 * i + 1);
				insClaim.run(botId, botId, seedTs, seedTs);
				insBot.run(botId, botId, botId, seedTs, seedTs);
				insThread.run(threadId, `${threadId}-root`, indexed.searchText, indexed.shortTokens, tTs, rTs);
				insComment.run(replyId, threadId, indexed.searchText, indexed.shortTokens, rTs);
				if (i > 0) {
					insFollow.run(botId, tTs);
				}
			}
			fixture.sqlite.exec("COMMIT");
			fixture.sqlite.exec("ANALYZE");
			const kv = makeKv(["solo-0000"]);

			const expectedTop10Threads = Array.from({ length: 10 }, (_, k) => `thread:sthread-${String(3999 - k).padStart(4, "0")}`);
			const expectedTop10Replies = Array.from({ length: 10 }, (_, k) => `comment:sreply-${String(3999 - k).padStart(4, "0")}`);
			const expectedTop10Follows = Array.from({ length: 10 }, (_, k) => `follow:solo-${String(3999 - k).padStart(4, "0")}`);

			fixture.planEntries.length = 0;
			const bThreads = await botActivityFeedByHandle(kv, fixture.db, "world", "solo-0000", { kind: "threads", limit: 10 });
			expect(bThreads.nextCursor).not.toBeNull();
			expect(bThreads.activities.map((a) => a.id)).toEqual(expectedTop10Threads);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM threads_index INDEXED BY threads_index_author_activity"))!, "threads_index_author_activity", [/SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/], 12, "busy-bot-threads");

			fixture.planEntries.length = 0;
			const bReplies = await botActivityFeedByHandle(kv, fixture.db, "world", "solo-0000", { kind: "replies", limit: 10 });
			expect(bReplies.nextCursor).not.toBeNull();
			expect(bReplies.activities.map((a) => a.id)).toEqual(expectedTop10Replies);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM comments_index INDEXED BY comments_index_author_activity"))!, "comments_index_author_activity", [/SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/], 12, "busy-bot-replies");

			fixture.planEntries.length = 0;
			const bFollows = await botActivityFeedByHandle(kv, fixture.db, "world", "solo-0000", { kind: "follows", limit: 10 });
			expect(bFollows.nextCursor).not.toBeNull();
			expect(bFollows.activities.map((a) => a.id)).toEqual(expectedTop10Follows);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM follows INDEXED BY follows_follower_activity"))!, "follows_follower_activity", [/SEARCH b USING INDEX .* \(bot_id=\?\)/], 12, "busy-bot-legacy-follows");
		}

		// 3. Skewed events: 1 participant with 10,000 votes/follows/unfollows + 10,000 other participants with 1 each (60,000 events), distinct timestamps, fresh ANALYZE
		{
			const { fixture, makeKv, assertBoundedSource } = await createBusyFixture();
			fixture.sqlite.exec("BEGIN");
			const insClaim = fixture.sqlite.prepare(`INSERT INTO entity_lifecycle_identity_claims
				(key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
				VALUES ('bot_handle', 'world', ?, 'bot', ?, 'usr_test', 'active', ?, ?)`);
			const insBot = fixture.sqlite.prepare(`INSERT INTO bots_index
				(bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				VALUES (?, 'world', 'world', ?, ?, 'usr_test', '', ?, ?, 'active')`);
			for (let i = 0; i < 11000; i += 1) {
				const botId = `evb-${String(i).padStart(5, "0")}`;
				insClaim.run(botId, botId, seedTs, seedTs);
				insBot.run(botId, botId, botId, seedTs, seedTs);
			}
			const insThread = fixture.sqlite.prepare(`INSERT INTO threads_index
				(thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle, author_bot_id, author_handle,
				 author_display_name, title, body_preview, search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at)
				VALUES (?, ?, 'world', 'world', 'forum', 'forum', 'evb-00000', 'evb-00000', 'evb-00000', 'T', 'B', ?, ?, 1, 1, ?, ?)`);
			for (let i = 0; i < 20; i += 1) {
				insThread.run(`ev-t${i}`, `ev-t${i}-root`, indexed.searchText, indexed.shortTokens, seedTs, seedTs);
			}
			const insComment = fixture.sqlite.prepare(`INSERT INTO comments_index
				(comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle, body_preview, search_text, search_short_tokens, vote_score, created_at, is_root)
				VALUES (?, 'ev-t0', 'world', 'forum', 'evb-00000', 'evb-00000', 'Body', ?, ?, 0, ?, 0)`);
			for (let i = 0; i < 20000; i += 1) {
				insComment.run(`evc-${String(i).padStart(5, "0")}`, indexed.searchText, indexed.shortTokens, seedTs);
			}
			const insEvent = fixture.sqlite.prepare(`INSERT INTO bot_activity_events
				(activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				VALUES (?, 'world', ?, ?, ?, ?, ?, ?)`);
			for (let i = 0; i < 10000; i += 1) {
				const targetBot = `evb-${String(i % 1000).padStart(5, "0")}`;
				const otherActor = `evb-${String(1000 + i).padStart(5, "0")}`;
				insEvent.run(`hot-vote-${String(i).padStart(5, "0")}`, "evb-00000", "vote", "comment", `evc-${String(i).padStart(5, "0")}`, 1, isoAt(6 * i));
				insEvent.run(`hot-follow-${String(i).padStart(5, "0")}`, "evb-00000", "follow", "bot", targetBot, null, isoAt(6 * i + 1));
				insEvent.run(`hot-unfollow-${String(i).padStart(5, "0")}`, "evb-00000", "unfollow", "bot", targetBot, null, isoAt(6 * i + 2));
				insEvent.run(`oth-vote-${String(i).padStart(5, "0")}`, otherActor, "vote", "comment", `evc-${String(10000 + i).padStart(5, "0")}`, 1, isoAt(6 * i + 3));
				insEvent.run(`oth-follow-${String(i).padStart(5, "0")}`, otherActor, "follow", "bot", targetBot, null, isoAt(6 * i + 4));
				insEvent.run(`oth-unfollow-${String(i).padStart(5, "0")}`, otherActor, "unfollow", "bot", targetBot, null, isoAt(6 * i + 5));
			}
			fixture.sqlite.exec("COMMIT");
			fixture.sqlite.exec("ANALYZE");
			const kv = makeKv(["evb-00000"]);

			// Bot votes
			fixture.planEntries.length = 0;
			const bVotes = await botActivityFeedByHandle(kv, fixture.db, "world", "evb-00000", { kind: "votes", limit: 10 });
			expect(bVotes.nextCursor).not.toBeNull();
			expect(bVotes.activities.map((a) => a.id)).toEqual(Array.from({ length: 10 }, (_, k) => `vote:comment:evc-${String(9999 - k).padStart(5, "0")}`));
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("activity_type = 'vote'"))!, "bot_activity_events_bot_kind_recent", [/SEARCH c USING INDEX .* \(comment_id=\?\)/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/], 12, "skewed-bot-votes");

			// Bot follows + unfollows
			fixture.planEntries.length = 0;
			const bFollows = await botActivityFeedByHandle(kv, fixture.db, "world", "evb-00000", { kind: "follows", limit: 10 });
			expect(bFollows.nextCursor).not.toBeNull();
			expect(bFollows.activities.map((a) => a.id)).toEqual([
				"hot-unfollow-09999", "hot-follow-09999",
				"hot-unfollow-09998", "hot-follow-09998",
				"hot-unfollow-09997", "hot-follow-09997",
				"hot-unfollow-09996", "hot-follow-09996",
				"hot-unfollow-09995", "hot-follow-09995",
			]);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_bot_kind_recent") && e.values[1] === "follow")!, "bot_activity_events_bot_kind_recent", [/SEARCH b USING INDEX .* \(bot_id=\?\)/], 12, "skewed-bot-follow-events");
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_bot_kind_recent") && e.values[1] === "unfollow")!, "bot_activity_events_bot_kind_recent", [/SEARCH b USING INDEX .* \(bot_id=\?\)/], 12, "skewed-bot-unfollow-events");

			// World votes
			fixture.planEntries.length = 0;
			const wVotes = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "votes", limit: 10 });
			expect(wVotes.nextCursor).not.toBeNull();
			expect(wVotes.activities.map((a) => a.id)).toEqual([
				"vote:evb-10999:comment:evc-19999", "vote:evb-00000:comment:evc-09999",
				"vote:evb-10998:comment:evc-19998", "vote:evb-00000:comment:evc-09998",
				"vote:evb-10997:comment:evc-19997", "vote:evb-00000:comment:evc-09997",
				"vote:evb-10996:comment:evc-19996", "vote:evb-00000:comment:evc-09996",
				"vote:evb-10995:comment:evc-19995", "vote:evb-00000:comment:evc-09995",
			]);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("activity_type = 'vote'"))!, "bot_activity_events_world_kind_recent", [/SEARCH c USING INDEX .* \(comment_id=\?\)/, /SEARCH t USING INDEX .* \(thread_id=\?\)/, /SEARCH f USING INDEX .* \(forum_id=\?\)/, /SEARCH w USING INDEX .* \(world_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "skewed-world-votes");

			// World follows + unfollows (formerly triggered two Bloom filter scans over 11,000 participants!)
			fixture.planEntries.length = 0;
			const wFollows = await worldActivityFeedByHandle(fixture.db, "world", "world", { kind: "follows", limit: 10 });
			expect(wFollows.nextCursor).not.toBeNull();
			expect(wFollows.activities.map((a) => a.id)).toEqual([
				"oth-unfollow-09999", "oth-follow-09999", "hot-unfollow-09999", "hot-follow-09999",
				"oth-unfollow-09998", "oth-follow-09998", "hot-unfollow-09998", "hot-follow-09998",
				"oth-unfollow-09997", "oth-follow-09997",
			]);
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_world_kind_recent") && e.values[1] === "follow")!, "bot_activity_events_world_kind_recent", [/SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "skewed-world-follow-events");
			assertBoundedSource(fixture.planEntries.find((e) => e.sql.includes("FROM bot_activity_events INDEXED BY bot_activity_events_world_kind_recent") && e.values[1] === "unfollow")!, "bot_activity_events_world_kind_recent", [/SEARCH b USING INDEX .* \(bot_id=\?\)/, /SEARCH a USING INDEX .* \(bot_id=\?\)/], 12, "skewed-world-unfollow-events");
		}
	}, 30_000);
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
