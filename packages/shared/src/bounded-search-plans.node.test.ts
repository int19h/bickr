/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
	cappedCountLimit,
	decodeHotCursor,
	decodeKeyCursor,
	encodeHotCursor,
	encodeKeyCursor,
	hotWindowCap,
	invalidCursorMessage,
	readBudget,
	searchCandidateCap,
	type BoundedReadBranch,
	type KeyCursor,
} from "./bounded-search";
import { classifySubstringQuery, requireAcceptedSubstringQuery, substringIndexFields } from "./indexed-substring-search";
import { parsePostSearchRequest, searchPosts } from "./post-search";
import {
	botActivityFeedByHandle,
	forumActivitySince,
	forumByHandle,
	listHotThreads,
	listThreadsPageWithReadState,
	searchThreads,
	sendSpotlightBatch,
	threadActivitySince,
	worldActivityFeedByHandle,
} from "./social";
import { kvKeys, type D1DatabaseLike, type D1PreparedStatementLike, type KVNamespaceLike } from "./storage";
import { InputError, parseLanguageTag } from "./validation";

const migrationDirectory = fileURLToPath(new URL("../../../migrations/", import.meta.url));
const evidenceLogPath = process.env.SEARCHCOST_M1_PLANS_LOG ?? "";
const evidenceLines: string[] = [];

function recordEvidence(line: string): void {
	evidenceLines.push(line);
}

afterAll(() => {
	if (evidenceLogPath && evidenceLines.length > 0) {
		mkdirSync(dirname(evidenceLogPath), { recursive: true });
		writeFileSync(evidenceLogPath, `${evidenceLines.join("\n")}\n`, "utf8");
	}
});

const openDbs: DatabaseSync[] = [];
afterEach(() => {
	for (const db of openDbs.splice(0)) {
		db.close();
	}
});

type CapturedStatement = {
	sql: string;
	values: unknown[];
	planRows: Array<{ id: number; parent: number; detail: string }>;
	planDetails: string[];
	rowsReturned: number;
	status?: {
		branch: BoundedReadBranch | null;
		gateCount: number | null;
		gatePostings: number | null;
		rawCount: number | null;
		floorTime: string | null;
		floorId: number | null;
	};
};

function createInstrumentedHarness() {
	const sqlite = new DatabaseSync(":memory:");
	openDbs.push(sqlite);
	for (const file of readdirSync(migrationDirectory).filter((file) => file.endsWith(".sql")).sort()) {
		sqlite.exec(readFileSync(`${migrationDirectory}/${file}`, "utf8"));
	}

	let instrCalls = 0;
	sqlite.function("instr", (haystack, needle) => {
		instrCalls += 1;
		if (haystack == null || needle == null) return null;
		const text = String(haystack);
		const target = String(needle);
		if (target.length === 0) return 1;
		const idx = text.indexOf(target);
		if (idx < 0) return 0;
		return [...text.slice(0, idx)].length + 1;
	});

	const tickCounts = new Map<string, number>();
	sqlite.function("m1_tick", { deterministic: false }, (tag: unknown, value: unknown) => {
		const key = String(tag);
		tickCounts.set(key, (tickCounts.get(key) ?? 0) + 1);
		return value as string | number | null;
	});

	const captured: CapturedStatement[] = [];
	const stmtMap = new WeakMap<D1PreparedStatementLike, { sql: string; values: unknown[] }>();

	const runAndCapture = (sql: string, values: unknown[], mode: "first" | "all" | "run") => {
		const planRows = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.all(...(values as []))
			.map((row) => ({ id: Number(row.id), parent: Number(row.parent), detail: String(row.detail) }));
		const planDetails = planRows.map((row) => row.detail);
		if (mode === "run") {
			const res = sqlite.prepare(sql).run(...(values as []));
			captured.push({ sql, values: [...values], planRows, planDetails, rowsReturned: 0 });
			return { success: true, meta: { changes: Number(res.changes) } };
		}
		if (mode === "first") {
			const row = sqlite.prepare(sql).get(...(values as [])) ?? null;
			captured.push({ sql, values: [...values], planRows, planDetails, rowsReturned: row ? 1 : 0 });
			return row;
		}
		const rows = sqlite.prepare(sql).all(...(values as [])) as Array<Record<string, unknown>>;
		const statusRow = rows.find((row) => Number(row._isStatus) === 1);
		const entry: CapturedStatement = {
			sql,
			values: [...values],
			planRows,
			planDetails,
			rowsReturned: rows.length,
			...(statusRow
				? {
					status: {
						branch: (statusRow._branch as BoundedReadBranch | null) ?? null,
						gateCount: statusRow._gateCount === null || statusRow._gateCount === undefined ? null : Number(statusRow._gateCount),
						gatePostings: statusRow._gatePostings === null || statusRow._gatePostings === undefined ? null : Number(statusRow._gatePostings),
						rawCount: statusRow._rawCount === null || statusRow._rawCount === undefined ? null : Number(statusRow._rawCount),
						floorTime: (statusRow._floorTime as string | null) ?? null,
						floorId: statusRow._floorId === null || statusRow._floorId === undefined ? null : Number(statusRow._floorId),
					},
				}
				: {}),
		};
		captured.push(entry);
		return { success: true, results: rows };
	};

	const makeStmt = (sql: string, values: unknown[] = []): D1PreparedStatementLike => {
		const stmt: D1PreparedStatementLike = {
			bind(...next) {
				return makeStmt(sql, next);
			},
			async first<T>() {
				return runAndCapture(sql, values, "first") as T | null;
			},
			async all<T>() {
				return runAndCapture(sql, values, "all") as { success: true; results: T[] };
			},
			async run() {
				return runAndCapture(sql, values, "run") as { success: true; meta: { changes: number } };
			},
		};
		stmtMap.set(stmt, { sql, values });
		return stmt;
	};

	const db: D1DatabaseLike = {
		prepare(sql) {
			return makeStmt(sql);
		},
		async batch(batch) {
			sqlite.exec("BEGIN");
			try {
				const results = batch.map((stmt) => {
					const state = stmtMap.get(stmt)!;
					if (/^\s*(?:SELECT|WITH)\b/i.test(state.sql)) {
						return runAndCapture(state.sql, state.values, "all");
					}
					return runAndCapture(state.sql, state.values, "run");
				});
				sqlite.exec("COMMIT");
				return results as Array<{ success: true; results?: unknown[]; meta?: { changes?: number } }>;
			} catch (err) {
				sqlite.exec("ROLLBACK");
				throw err;
			}
		},
	};

	/**
	 * Re-run a captured bounded-source statement with m1_tick instrumentation inside
	 * raw producers and dimension joins, asserting identical EXPLAIN QUERY PLAN.
	 */
	const measureStatement = (entry: CapturedStatement) => {
		let instrumented = entry.sql;
		instrumented = instrumented.replace(
			/_walk_eq AS MATERIALIZED \(\s*SELECT ([^,]+ AS _t), rowid AS _id/i,
			"_walk_eq AS MATERIALIZED (SELECT $1, rowid AS _id, m1_tick('walk_eq', 1) AS _tick",
		);
		instrumented = instrumented.replace(
			/_walk_old AS MATERIALIZED \(\s*SELECT ([^,]+ AS _t), rowid AS _id/i,
			"_walk_old AS MATERIALIZED (SELECT $1, rowid AS _id, m1_tick('walk_old', 1) AS _tick",
		);
		instrumented = instrumented.replace(
			/_walk AS MATERIALIZED \(\s*SELECT ([^,]+ AS _t), rowid AS _id/i,
			"_walk AS MATERIALIZED (SELECT $1, rowid AS _id, m1_tick('walk', 1) AS _tick",
		);
		instrumented = instrumented.replace(
			/_hot_window AS MATERIALIZED \(\s*SELECT t\.rowid AS _rid/i,
			"_hot_window AS MATERIALIZED (SELECT t.rowid AS _rid, m1_tick('hot_window', 1) AS _tick",
		);
		instrumented = instrumented.replace(
			/CROSS JOIN (forums_index|worlds_index|threads_index|comments_index|bots_index|bot_activity_events|follows) (\w+) ON ([^\n]+)/g,
			(_match, tbl: string, alias: string, onClause: string) => {
				const isSource = /^\s*\w+\.rowid\s*=\s*/.test(onClause);
				const kind = isSource ? "src" : "join";
				const arg = isSource ? "1" : `${alias}.rowid`;
				return `CROSS JOIN ${tbl} ${alias} ON ${onClause} AND m1_tick('${kind}_${tbl}_${alias}', ${arg}) IS NOT NULL`;
			},
		);

		const instPlan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${instrumented}`)
			.all(...(entry.values as []))
			.map((row) => String(row.detail));
		expect(instPlan, "Instrumented plan drifted from production SQL").toEqual(entry.planDetails);

		tickCounts.clear();
		const instRows = sqlite.prepare(instrumented).all(...(entry.values as []));
		expect(instRows.length, "Instrumented query changed returned row count").toBe(entry.rowsReturned);
		const counts: Record<string, number> = {};
		for (const [k, v] of tickCounts.entries()) {
			counts[k] = v;
		}
		return counts;
	};

	const assertNoSortBeforeRawLimit = (entry: CapturedStatement, label: string) => {
		for (const rawNodeName of [
			"MATERIALIZE _walk",
			"MATERIALIZE _walk_eq",
			"MATERIALIZE _walk_old",
			"MATERIALIZE _walk_page",
			"MATERIALIZE _walk_page_eq",
			"MATERIALIZE _walk_page_old",
			"MATERIALIZE _hot_window",
		]) {
			const node = entry.planRows.find((r) => r.detail === rawNodeName);
			if (!node) continue;
			const directChildren = entry.planRows.filter((r) => r.parent === node.id).map((r) => r.detail);
			expect(
				directChildren.some((d) => d.includes("USE TEMP B-TREE")),
				`${label}: unexpected sort before limit in ${rawNodeName}: ${directChildren.join(" | ")}`,
			).toBe(false);
		}
		expect(
			entry.planDetails.some((d) => d.includes("BLOOM FILTER")),
			`${label}: unexpected BLOOM FILTER`,
		).toBe(false);
	};

	const kvStore = new Map<string, unknown>();
	const kv: KVNamespaceLike = {
		async get(key: string, type?: string | { type?: string }) {
			const value = kvStore.get(key);
			if (value === undefined) return null;
			const wantsJson = type === "json" || (typeof type === "object" && type !== null && type.type === "json");
			return (wantsJson ? value : JSON.stringify(value)) as never;
		},
		async put(key: string, value: string) {
			kvStore.set(key, JSON.parse(value));
		},
		async delete(key: string) {
			kvStore.delete(key);
		},
	};

	return {
		sqlite,
		db,
		kv,
		kvStore,
		captured,
		reset() {
			captured.length = 0;
			instrCalls = 0;
		},
		instrCalls: () => instrCalls,
		measureStatement,
		assertNoSortBeforeRawLimit,
	};
}

function seedBaseEntities(
	h: ReturnType<typeof createInstrumentedHarness>,
	opts: {
		worlds: Array<{ id: string; handle: string }>;
		forums: Array<{ id: string; worldId: string; worldHandle: string; handle: string; deletedAt?: string | null }>;
		bots: Array<{ id: string; worldId: string; worldHandle: string; handle: string; deletedAt?: string | null }>;
	},
) {
	const ts = "2026-01-01T00:00:00.000Z";
	h.sqlite.exec("BEGIN");
	for (const w of opts.worlds) {
		h.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('world_handle', 'global', ?, 'world', ?, 'usr_1', 'active', ?, ?)`,
		).run(w.handle, w.id, ts, ts);
		h.sqlite.prepare(
			`INSERT INTO worlds_index (world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
			 VALUES (?, ?, ?, '', 'usr_1', 'public', ?, ?, 'active')`,
		).run(w.id, w.handle, w.handle, ts, ts);
		h.kvStore.set(kvKeys.world(w.id), {
			id: w.id,
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: w.handle,
			language: "en",
			name: { lang: "en", text: w.handle },
			description: { lang: "en", text: "" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_1",
			createdAt: ts,
			updatedAt: ts,
		});
	}
	for (const f of opts.forums) {
		h.sqlite.prepare(
			`INSERT INTO forums_index (forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at, deleted_at)
			 VALUES (?, ?, ?, ?, '', 'usr_1', ?, ?, ?)`,
		).run(f.id, f.worldId, f.worldHandle, f.handle, ts, ts, f.deletedAt ?? null);
		h.kvStore.set(kvKeys.forum(f.id), {
			id: f.id,
			type: "forum",
			schemaVersion: 1,
			revision: 1,
			worldId: f.worldId,
			worldHandle: f.worldHandle,
			handle: f.handle,
			language: "en",
			description: { lang: "en", text: "" },
			createdByUserId: "usr_1",
			readOnly: false,
			createdAt: ts,
			updatedAt: ts,
			...(f.deletedAt ? { deletedAt: f.deletedAt } : {}),
		});
	}
	for (const b of opts.bots) {
		h.sqlite.prepare(
			`INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
			 VALUES ('bot_handle', ?, ?, 'bot', ?, 'usr_1', 'active', ?, ?)`,
		).run(b.worldId, b.handle, b.id, ts, ts);
		h.sqlite.prepare(
			`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, deleted_at, lifecycle_state)
			 VALUES (?, ?, ?, ?, ?, 'usr_1', '', ?, ?, ?, 'active')`,
		).run(b.id, b.worldId, b.worldHandle, b.handle, b.handle, ts, ts, b.deletedAt ?? null);
		h.kvStore.set(kvKeys.bot(b.id), {
			id: b.id,
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: b.worldId,
			homeWorldHandle: b.worldHandle,
			ownerUserId: "usr_1",
			handle: b.handle,
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: { lang: "en", text: b.handle },
			shortBio: { lang: "en", text: "" },
			prompt: { lang: "en", text: "" },
			tick: { enabled: false, intervalMinutes: 60 },
			toolSettings: {},
			createdAt: ts,
			updatedAt: ts,
			...(b.deletedAt ? { deletedAt: b.deletedAt } : {}),
		});
	}
	h.sqlite.exec("COMMIT");
}

function populateScaleFixture(
	h: ReturnType<typeof createInstrumentedHarness>,
	scale: "small" | "large",
) {
	const tieRows = scale === "large" ? 40_000 : 1_500;
	const olderRows = scale === "large" ? 2_000 : 1_200;
	const tieTs = "2026-11-29T12:00:00.000Z";
	const oldTs = "2026-11-20T12:00:00.000Z";
	const wbOldTs = "2026-10-01T12:00:00.000Z";

	seedBaseEntities(h, {
		worlds: [
			{ id: "world_a", handle: "world-a" },
			{ id: "world_b", handle: "world-b" },
		],
		forums: [
			{ id: "forum_a", worldId: "world_a", worldHandle: "world-a", handle: "general" },
			{ id: "forum_a_hidden", worldId: "world_a", worldHandle: "world-a", handle: "hidden", deletedAt: "2026-11-29T00:00:00.000Z" },
			{ id: "forum_b", worldId: "world_b", worldHandle: "world-b", handle: "general" },
		],
		bots: [
			{ id: "bot_a", worldId: "world_a", worldHandle: "world-a", handle: "alice" },
			{ id: "bot_b", worldId: "world_b", worldHandle: "world-b", handle: "alice" },
			{ id: "bot_target", worldId: "world_a", worldHandle: "world-a", handle: "target" },
		],
	});

	const insThread = h.sqlite.prepare(
		`INSERT INTO threads_index (
			thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
			author_bot_id, author_handle, author_display_name, title, body_preview,
			search_text, search_short_tokens, vote_score, comment_count, recent_comment_count, created_at, last_activity_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
	);
	const insComment = h.sqlite.prepare(
		`INSERT INTO comments_index (
			comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
			body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
	);
	const insFollow = h.sqlite.prepare(
		`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES ('world_a', 'bot_a', ?, ?)`,
	);
	const insEvent = h.sqlite.prepare(
		`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
		 VALUES (?, 'world_a', 'bot_a', ?, ?, ?, ?, ?)`,
	);

	// Precompute indexed fields for repeated templates so inserting 40,000 rows stays fast.
	const fCommon = substringIndexFields("the abc xxx bcd abc**def**ghi plain body");
	const fPlain = substringIndexFields("plain neutral body without target");
	const fRare = substringIndexFields("the quasar abcd abcdefghi 😀 xy rare needle");
	const fWbOld = substringIndexFields("the old world b match");

	h.sqlite.exec("BEGIN");
	// 1. 40,000 (or 1,500) rows in world_a at tieTs: two thirds (interleaved) have "the" + "abc xxx bcd" + "abc**def**ghi";
	//    rowids 1..10 have rare "quasar", "abcd", "abcdefghi", single emoji "😀", and short "xy".
	//    Also include hidden-forum rows in the newest 50 positions to exercise post-read visibility filtering.
	for (let i = 1; i <= tieRows; i += 1) {
		const isRare = i <= 10;
		const isHidden = i > tieRows - 50;
		const fields = isRare ? fRare : i % 3 !== 0 ? fCommon : fPlain;
		const forumId = isHidden ? "forum_a_hidden" : "forum_a";
		const forumHandle = isHidden ? "hidden" : "general";
		insThread.run(
			`wa_tie_${String(i).padStart(5, "0")}`,
			`wa_tie_${String(i).padStart(5, "0")}_root`,
			"world_a",
			"world-a",
			forumId,
			forumHandle,
			"bot_a",
			"alice",
			"alice",
			"Title",
			"Body",
			fields.searchText,
			fields.shortTokens,
			i % 7,
			tieTs,
			tieTs,
		);
	}
	// 2. Older rows in world_a (at oldTs) so two-range cursor at rowid=100 reads 99 in tie + 901 older.
	for (let i = 1; i <= olderRows; i += 1) {
		insThread.run(
			`wa_old_${String(i).padStart(5, "0")}`,
			`wa_old_${String(i).padStart(5, "0")}_root`,
			"world_a",
			"world-a",
			"forum_a",
			"general",
			"bot_a",
			"alice",
			"alice",
			"Old Title",
			"Old Body",
			fCommon.searchText,
			fCommon.shortTokens,
			0,
			oldTs,
			oldTs,
		);
	}
	// 3. World B: 1,500 newer plain rows + 10 old rows with "the" (spec 12.2: same word only in old rows of world B).
	for (let i = 1; i <= 1_500; i += 1) {
		insThread.run(
			`wb_new_${String(i).padStart(5, "0")}`,
			`wb_new_${String(i).padStart(5, "0")}_root`,
			"world_b",
			"world-b",
			"forum_b",
			"general",
			"bot_b",
			"alice",
			"alice",
			"WB New",
			"WB New",
			fPlain.searchText,
			fPlain.shortTokens,
			0,
			tieTs,
			tieTs,
		);
	}
	for (let i = 1; i <= 10; i += 1) {
		insThread.run(
			`wb_old_${String(i).padStart(5, "0")}`,
			`wb_old_${String(i).padStart(5, "0")}_root`,
			"world_b",
			"world-b",
			"forum_b",
			"general",
			"bot_b",
			"alice",
			"alice",
			"WB Old",
			"WB Old",
			fWbOld.searchText,
			fWbOld.shortTokens,
			0,
			wbOldTs,
			wbOldTs,
		);
	}

	// 4. Comments in world_a (including root comments + replies with common/rare/short/emoji)
	const commentCount = scale === "large" ? 3_000 : 1_500;
	for (let i = 1; i <= commentCount; i += 1) {
		const isRare = i <= 10;
		const isRoot = i > commentCount - 200 ? 1 : 0;
		const fields = isRare ? fRare : fCommon;
		insComment.run(
			`wa_cmt_${String(i).padStart(5, "0")}`,
			"wa_tie_00001",
			"world_a",
			"forum_a",
			"bot_a",
			"alice",
			"Reply",
			fields.searchText,
			fields.shortTokens,
			i <= commentCount - 1_000 ? oldTs : tieTs,
			isRoot,
		);
	}

	// 5. Legacy follows that ALL have active target bots AND matching bot_activity_events + votes + follow/unfollow events
	const insLegacyClaim = h.sqlite.prepare(
		`INSERT INTO entity_lifecycle_identity_claims (key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id, claim_state, created_at, updated_at)
		 VALUES ('bot_handle', 'world_a', ?, 'bot', ?, 'usr_1', 'active', ?, ?)`,
	);
	const insLegacyBot = h.sqlite.prepare(
		`INSERT INTO bots_index (
			bot_id, home_world_id, home_world_handle, owner_user_id, handle, display_name, short_bio,
			lifecycle_state, created_at, updated_at
		) VALUES (?, 'world_a', 'world-a', 'usr_1', ?, ?, '', 'active', ?, ?)`,
	);
	const eventCount = scale === "large" ? 2_500 : 1_200;
	for (let i = 1; i <= eventCount; i += 1) {
		const ts = new Date(Date.parse("2026-11-28T00:00:00.000Z") + i * 1000).toISOString();
		const targetBotId = `legacy_target_${i}`;
		insLegacyClaim.run(targetBotId, targetBotId, ts, ts);
		insLegacyBot.run(targetBotId, targetBotId, targetBotId, ts, ts);
		insFollow.run(targetBotId, ts);
		insEvent.run(`ev_leg_${i}`, "follow", "bot", targetBotId, null, ts);
		insEvent.run(`ev_vote_${i}`, "vote", "comment", "wa_cmt_00001", 1, ts);
		insEvent.run(`ev_unfol_${i}`, "unfollow", "bot", "bot_target", null, ts);
	}
	h.sqlite.exec("COMMIT");

	return { tieRows, olderRows, tieTs, oldTs, wbOldTs };
}

describe("Milestone 1 query budgets, growth, and cursors (12.1, 12.2, 12.4)", () => {
	it.each(["none", "fresh"] as const)(
		"12.1 & 12.2 & 12.4: bounds gate postings, raw reads, joins, growth, and deep cursors under %s statistics",
		async (statsMode) => {
			recordEvidence(`\n=== STATS MODE: ${statsMode} ===`);

			const runScale = async (scale: "small" | "large") => {
				const h = createInstrumentedHarness();
				const meta = populateScaleFixture(h, scale);
				if (statsMode === "fresh") {
					h.sqlite.exec("ANALYZE");
				}
				const metrics: Record<string, {
					branch: string | null;
					gateCount: number | null;
					gatePostings: number | null;
					rawCount: number | null;
					sourceLookups: number;
					joins: number;
					walkEq: number;
					walkOld: number;
					walk: number;
					plan: string[];
				}> = {};

				const sourceStmt = (index: number): CapturedStatement => {
					const bounded = h.captured.filter((c) => c.status !== undefined);
					const found = bounded[index];
					expect(found, `${statsMode}:${scale}: missing bounded-source statement at index ${index} (found ${bounded.length})`).toBeDefined();
					return found!;
				};

				const recordSource = (label: string, entry: CapturedStatement, expectBranch: "walk" | "candidate") => {
					h.assertNoSortBeforeRawLimit(entry, `${statsMode}:${scale}:${label}`);
					const counts = h.measureStatement(entry);
					const sourceLookups = Object.entries(counts)
						.filter(([k]) => k.startsWith("src_"))
						.reduce((acc, [, v]) => acc + v, 0);
					const joinTotal = Object.entries(counts)
						.filter(([k]) => k.startsWith("join_"))
						.reduce((acc, [, v]) => acc + v, 0);
					const status = entry.status;
					expect(status, `${statsMode}:${scale}:${label}: missing status row`).toBeDefined();
					if (status) {
						expect(status.branch, `${statsMode}:${scale}:${label}: branch`).toBe(expectBranch);
						expect(status.gatePostings ?? 0, `${statsMode}:${scale}:${label}: gatePostings`).toBeLessThanOrEqual(3 * (searchCandidateCap + 1));
						if (status.branch === "candidate") {
							expect(status.rawCount ?? 0, `${statsMode}:${scale}:${label}: cand rawCount`).toBeLessThanOrEqual(searchCandidateCap);
							expect((counts.walk ?? 0) + (counts.walk_eq ?? 0) + (counts.walk_old ?? 0), `${statsMode}:${scale}:${label}: inactive walk must read 0`).toBe(0);
							expect(status.floorTime, `${statsMode}:${scale}:${label}: cand floor`).toBeNull();
						} else {
							expect(status.rawCount ?? 0, `${statsMode}:${scale}:${label}: walk rawCount`).toBeLessThanOrEqual(readBudget);
						}
					}
					metrics[label] = {
						branch: status?.branch ?? null,
						gateCount: status?.gateCount ?? null,
						gatePostings: status?.gatePostings ?? null,
						rawCount: status?.rawCount ?? null,
						sourceLookups,
						joins: joinTotal,
						walkEq: counts.walk_eq ?? 0,
						walkOld: counts.walk_old ?? 0,
						walk: counts.walk ?? 0,
						plan: entry.planDetails,
					};
					if (scale === "large") {
						recordEvidence(
							`[12.1/${statsMode}/${label}] branch=${status?.branch ?? "n/a"} gateCount=${status?.gateCount ?? "n/a"} gatePostings=${status?.gatePostings ?? "n/a"} raw=${status?.rawCount ?? counts.hot_window ?? "n/a"} walk=${counts.walk ?? 0} walk_eq=${counts.walk_eq ?? 0} walk_old=${counts.walk_old ?? 0} src=${sourceLookups} joins=${joinTotal}`,
						);
						recordEvidence(`  PLAN: ${entry.planDetails.join(" -> ")}`);
					}
				};

				// 1. Common word "the" (walk branch) across world activity, bot activity, post search, forum New, bot searchThreads
				//    Early-LIMIT regression bounds: common-word walk pages must stop once `limit + 1` (21) visible rows are found
				//    instead of reading/joining all 1,000 walked rows.
				//    - Threads in world_a have 50 hidden-forum rows newest, then 2/3 match -> ~82 source rows (<= 110).
				//    - Replies in world_a have 200 is_root=1 rows newest, then all match -> 221 source rows (<= 250) and <= 84 joins.
				const qThe = requireAcceptedSubstringQuery(classifySubstringQuery("the"));
				h.reset();
				const waThe = await worldActivityFeedByHandle(h.db, "world_a", "world-a", { kind: "all", search: qThe, limit: 20 });
				expect(waThe.activities.length).toBe(20);
				recordSource("world_activity_thread_common", sourceStmt(0), "walk");
				recordSource("world_activity_reply_common", sourceStmt(1), "walk");
				expect(metrics["world_activity_thread_common"]!.sourceLookups).toBeLessThanOrEqual(110);
				expect(metrics["world_activity_thread_common"]!.joins).toBeLessThanOrEqual(150);
				expect(metrics["world_activity_reply_common"]!.sourceLookups).toBeLessThanOrEqual(250);
				expect(metrics["world_activity_reply_common"]!.joins).toBeLessThanOrEqual(100);

				h.reset();
				await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", { kind: "all", search: qThe, limit: 20 });
				recordSource("bot_activity_thread_common", sourceStmt(0), "walk");
				recordSource("bot_activity_reply_common", sourceStmt(1), "walk");
				expect(metrics["bot_activity_thread_common"]!.sourceLookups).toBeLessThanOrEqual(110);
				expect(metrics["bot_activity_thread_common"]!.joins).toBeLessThanOrEqual(110);
				expect(metrics["bot_activity_reply_common"]!.sourceLookups).toBeLessThanOrEqual(250);
				expect(metrics["bot_activity_reply_common"]!.joins).toBeLessThanOrEqual(80);

				// World B common word only in old rows -> empty page with searchedBackTo + nextCursor, zero dimension joins!
				h.reset();
				const wbThe = await searchPosts(h.db, parsePostSearchRequest({ query: "the", world: "world-b", types: "thread" }));
				expect(wbThe.results).toEqual([]);
				expect(wbThe.nextCursor).not.toBeNull();
				expect(wbThe.searchedBackTo).toBe(meta.tieTs);
				recordSource("post_search_world_b_common_old", sourceStmt(0), "walk");
				expect(metrics["post_search_world_b_common_old"]!.joins).toBe(0);

				// 2. Rare word "quasar", single emoji "😀", short "xy" -> candidate branch
				for (const [tag, qStr] of [["rare_trigram", "quasar"], ["emoji_short", "😀"], ["ascii_short", "xy"]] as const) {
					h.reset();
					const ps = await searchPosts(h.db, parsePostSearchRequest({ query: qStr, world: "world-a", types: "thread,comment" }));
					expect(ps.results.length, tag).toBe(20);
					recordSource(`post_search_thread_${tag}`, sourceStmt(0), "candidate");
					recordSource(`post_search_comment_${tag}`, sourceStmt(1), "candidate");
				}

				// 3. Phrases with all-common probes: "abcd" (among "abc xxx bcd") and "abcdefghi" (among "abc**def**ghi") -> walk branch, bounded!
				for (const [tag, phrase] of [["phrase_abcd", "abcd"], ["phrase_abcdefghi", "abcdefghi"]] as const) {
					h.reset();
					const ps = await searchPosts(h.db, parsePostSearchRequest({ query: phrase, world: "world-a", types: "thread" }));
					expect(ps.nextCursor, tag).not.toBeNull();
					recordSource(`post_search_thread_${tag}`, sourceStmt(0), "walk");
				}

				// 4. Forum list New (unfiltered walk, rare candidate, common walk) + later pages (R === r two-range!)
				h.reset();
				const forumNewUnfP1 = await listThreadsPageWithReadState(h.db, "forum_a", null, { sort: "recent", limit: 20 });
				expect(forumNewUnfP1.nextCursor).not.toBeNull();
				recordSource("forum_new_unfiltered", sourceStmt(0), "walk");
				expect(metrics["forum_new_unfiltered"]!.sourceLookups).toBe(21);
				expect(metrics["forum_new_unfiltered"]!.joins).toBe(42);

				h.reset();
				const forumNewUnfP2 = await listThreadsPageWithReadState(h.db, "forum_a", null, {
					sort: "recent",
					limit: 20,
					cursor: forumNewUnfP1.nextCursor!,
				});
				expect(forumNewUnfP2.threads.length).toBe(20);
				recordSource("forum_new_unfiltered_p2", sourceStmt(0), "walk");
				expect(metrics["forum_new_unfiltered_p2"]!.sourceLookups).toBe(21);
				expect(metrics["forum_new_unfiltered_p2"]!.joins).toBe(42);

				h.reset();
				const forumNewComP1 = await listThreadsPageWithReadState(h.db, "forum_a", null, { sort: "recent", search: qThe, limit: 20 });
				expect(forumNewComP1.nextCursor).not.toBeNull();
				recordSource("forum_new_common", sourceStmt(0), "walk");
				expect(metrics["forum_new_common"]!.sourceLookups).toBeLessThanOrEqual(45);
				expect(metrics["forum_new_common"]!.joins).toBeLessThanOrEqual(50);

				h.reset();
				const forumNewComP2 = await listThreadsPageWithReadState(h.db, "forum_a", null, {
					sort: "recent",
					search: qThe,
					limit: 20,
					cursor: forumNewComP1.nextCursor!,
				});
				expect(forumNewComP2.threads.length).toBe(20);
				recordSource("forum_new_common_p2", sourceStmt(0), "walk");
				expect(metrics["forum_new_common_p2"]!.sourceLookups).toBeLessThanOrEqual(45);
				expect(metrics["forum_new_common_p2"]!.joins).toBeLessThanOrEqual(50);

				h.reset();
				await listThreadsPageWithReadState(h.db, "forum_a", null, {
					sort: "recent",
					search: requireAcceptedSubstringQuery(classifySubstringQuery("quasar")),
					limit: 20,
				});
				recordSource("forum_new_rare", sourceStmt(0), "candidate");

				// 5. Unfiltered activity sources (first page + later-page R === r on every single-source tab)
				h.reset();
				const botAll = await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", { kind: "all", limit: 20 });
				expect(botAll.activities.length).toBeGreaterThan(0);
				recordSource("bot_act_unfiltered_thread", sourceStmt(0), "walk");
				recordSource("bot_act_unfiltered_reply", sourceStmt(1), "walk");
				recordSource("bot_act_unfiltered_vote", sourceStmt(2), "walk");
				recordSource("bot_act_unfiltered_legacy_follow", sourceStmt(3), "walk");
				expect(metrics["bot_act_unfiltered_legacy_follow"]!.joins).toBe(0);
				recordSource("bot_act_unfiltered_follow_event", sourceStmt(4), "walk");
				recordSource("bot_act_unfiltered_unfollow_event", sourceStmt(5), "walk");
				expect(metrics["bot_act_unfiltered_vote"]!.sourceLookups).toBe(21);
				expect(metrics["bot_act_unfiltered_follow_event"]!.sourceLookups).toBe(21);
				expect(metrics["bot_act_unfiltered_unfollow_event"]!.sourceLookups).toBe(21);

				// Single-source unsearched later pages (R === r two-range on page 2 for bot & world activity tabs)
				for (const tabKind of ["threads", "replies", "votes", "follows"] as const) {
					const botP1 = await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", { kind: tabKind, limit: 20 });
					expect(botP1.nextCursor, `bot ${tabKind} p1`).not.toBeNull();
					h.reset();
					const botP2 = await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", {
						kind: tabKind,
						limit: 20,
						cursor: decodeKeyCursor(botP1.nextCursor!),
					});
					expect(botP2.activities.length, `bot ${tabKind} p2`).toBe(20);
					if (tabKind === "follows") {
						recordSource("bot_act_unfiltered_follows_legacy_p2", sourceStmt(0), "walk");
						recordSource("bot_act_unfiltered_follows_ev_p2", sourceStmt(1), "walk");
						recordSource("bot_act_unfiltered_follows_unev_p2", sourceStmt(2), "walk");
						expect(metrics["bot_act_unfiltered_follows_legacy_p2"]!.joins).toBe(0);
						expect(metrics["bot_act_unfiltered_follows_ev_p2"]!.sourceLookups).toBeLessThanOrEqual(25);
						expect(metrics["bot_act_unfiltered_follows_unev_p2"]!.sourceLookups).toBeLessThanOrEqual(25);
					} else {
						const lbl = `bot_act_unfiltered_${tabKind}_p2`;
						recordSource(lbl, sourceStmt(0), "walk");
						expect(metrics[lbl]!.sourceLookups, `${lbl} src`).toBeLessThanOrEqual(25);
						expect(metrics[lbl]!.joins, `${lbl} joins`).toBeLessThanOrEqual(90);
					}

					const worldP1 = await worldActivityFeedByHandle(h.db, "world_a", "world-a", { kind: tabKind, limit: 20 });
					expect(worldP1.nextCursor, `world ${tabKind} p1`).not.toBeNull();
					h.reset();
					const worldP2 = await worldActivityFeedByHandle(h.db, "world_a", "world-a", {
						kind: tabKind,
						limit: 20,
						cursor: decodeKeyCursor(worldP1.nextCursor!),
					});
					expect(worldP2.activities.length, `world ${tabKind} p2`).toBe(20);
					if (tabKind === "follows") {
						recordSource("world_act_unfiltered_follows_legacy_p2", sourceStmt(0), "walk");
						recordSource("world_act_unfiltered_follows_ev_p2", sourceStmt(1), "walk");
						recordSource("world_act_unfiltered_follows_unev_p2", sourceStmt(2), "walk");
						expect(metrics["world_act_unfiltered_follows_legacy_p2"]!.joins).toBe(0);
						expect(metrics["world_act_unfiltered_follows_ev_p2"]!.sourceLookups).toBeLessThanOrEqual(25);
						expect(metrics["world_act_unfiltered_follows_unev_p2"]!.sourceLookups).toBeLessThanOrEqual(25);
					} else {
						const lbl = `world_act_unfiltered_${tabKind}_p2`;
						recordSource(lbl, sourceStmt(0), "walk");
						expect(metrics[lbl]!.sourceLookups, `${lbl} src`).toBeLessThanOrEqual(25);
						expect(metrics[lbl]!.joins, `${lbl} joins`).toBeLessThanOrEqual(110);
					}
				}

				// Searched single-source later pages (R === r two-range on page 2 for bot/world activity tabs + single-type post search)
				for (const tabKind of ["threads", "replies"] as const) {
					const baP1 = await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", { kind: tabKind, search: qThe, limit: 20 });
					expect(baP1.nextCursor, `bot search ${tabKind} p1`).not.toBeNull();
					h.reset();
					const baP2 = await botActivityFeedByHandle(h.kv, h.db, "world_a", "alice", {
						kind: tabKind,
						search: qThe,
						limit: 20,
						cursor: decodeKeyCursor(baP1.nextCursor!),
					});
					expect(baP2.activities.length, `bot search ${tabKind} p2`).toBe(20);
					const botLbl = `bot_act_common_${tabKind}_p2`;
					recordSource(botLbl, sourceStmt(0), "walk");
					expect(metrics[botLbl]!.sourceLookups, `${botLbl} src`).toBeLessThanOrEqual(45);
					expect(metrics[botLbl]!.joins, `${botLbl} joins`).toBeLessThanOrEqual(80);

					const waP1 = await worldActivityFeedByHandle(h.db, "world_a", "world-a", { kind: tabKind, search: qThe, limit: 20 });
					expect(waP1.nextCursor, `world search ${tabKind} p1`).not.toBeNull();
					h.reset();
					const waP2 = await worldActivityFeedByHandle(h.db, "world_a", "world-a", {
						kind: tabKind,
						search: qThe,
						limit: 20,
						cursor: decodeKeyCursor(waP1.nextCursor!),
					});
					expect(waP2.activities.length, `world search ${tabKind} p2`).toBe(20);
					const lbl = `world_act_common_${tabKind}_p2`;
					recordSource(lbl, sourceStmt(0), "walk");
					expect(metrics[lbl]!.sourceLookups, `${lbl} src`).toBeLessThanOrEqual(45);
					expect(metrics[lbl]!.joins, `${lbl} joins`).toBeLessThanOrEqual(100);
				}

				for (const postType of ["thread", "comment"] as const) {
					const psP1 = await searchPosts(h.db, { query: qThe, types: [postType], worldHandle: "world-a" });
					expect(psP1.nextCursor, `post search ${postType} p1`).not.toBeNull();
					h.reset();
					const psP2 = await searchPosts(h.db, {
						query: qThe,
						types: [postType],
						worldHandle: "world-a",
						cursor: decodeKeyCursor(psP1.nextCursor!),
					});
					expect(psP2.results.length, `post search ${postType} p2`).toBe(20);
					const lbl = `post_search_${postType}_common_p2`;
					recordSource(lbl, sourceStmt(0), "walk");
					expect(metrics[lbl]!.sourceLookups, `${lbl} src`).toBeLessThanOrEqual(45);
					expect(metrics[lbl]!.joins, `${lbl} joins`).toBeLessThanOrEqual(75);
				}

				// 6. Bot searchThreads (candidate + walk + later page)
				h.reset();
				const stRare = await searchThreads(h.db, "world_a", "quasar", 20);
				expect(stRare.posts.length).toBe(20);
				recordSource("bot_search_threads_rare_t", sourceStmt(0), "candidate");
				recordSource("bot_search_threads_rare_c", sourceStmt(1), "candidate");

				h.reset();
				const stCommon = await searchThreads(h.db, "world_a", "the", 20);
				expect(stCommon.posts.length).toBe(20);
				expect(stCommon.nextCursor).not.toBeNull();
				recordSource("bot_search_threads_common_t", sourceStmt(0), "walk");
				recordSource("bot_search_threads_common_c", sourceStmt(1), "walk");
				expect(metrics["bot_search_threads_common_t"]!.sourceLookups).toBeLessThanOrEqual(110);
				expect(metrics["bot_search_threads_common_t"]!.joins).toBeLessThanOrEqual(110);
				expect(metrics["bot_search_threads_common_c"]!.sourceLookups).toBeLessThanOrEqual(250);
				expect(metrics["bot_search_threads_common_c"]!.joins).toBeLessThanOrEqual(80);

				h.reset();
				const stCommonP2 = await searchThreads(h.db, "world_a", "the", 20, undefined, stCommon.nextCursor);
				expect(stCommonP2.posts.length).toBe(20);
				recordSource("bot_search_threads_common_t_p2", sourceStmt(0), "walk");
				recordSource("bot_search_threads_common_c_p2", sourceStmt(1), "walk");
				expect(metrics["bot_search_threads_common_t_p2"]!.sourceLookups).toBeLessThanOrEqual(45);
				expect(metrics["bot_search_threads_common_t_p2"]!.joins).toBeLessThanOrEqual(50);

				// 7. 12.4 Deep cursors inside the timestamp tie for all 3 rank relations (R = r, R > r, R < r)
				//    R = r at rowid = 100 in tieTs: 99 entries in _walk_eq + 901 older entries in _walk_old = 1,000 raw entries,
				//    but _walk_page_eq fills 21 visible rows after ~32 source lookups so _walk_page_old reads 0 rows!
				const cursorRank0Row100 = decodeKeyCursor(encodeKeyCursor({ t: meta.tieTs, r: 0, id: 100 }));
				h.reset();
				const deepEq = await searchPosts(
					h.db,
					{ query: qThe, types: ["thread", "comment"], worldHandle: "world-a", cursor: cursorRank0Row100 },
				);
				expect(deepEq.results.length).toBe(20);
				recordSource("cursor_R_eq_r_tie99_old901", sourceStmt(0), "walk");
				expect(metrics["cursor_R_eq_r_tie99_old901"]!.walkEq).toBe(99);
				expect(metrics["cursor_R_eq_r_tie99_old901"]!.walkOld).toBe(901);
				expect(metrics["cursor_R_eq_r_tie99_old901"]!.rawCount).toBe(1_000);
				expect(metrics["cursor_R_eq_r_tie99_old901"]!.sourceLookups).toBeLessThanOrEqual(45);
				expect(metrics["cursor_R_eq_r_tie99_old901"]!.joins).toBeLessThanOrEqual(50);
				// Comment source (rank 1) with rank 0 cursor -> R > r (single range created_at <= t)
				const commentRgtR = sourceStmt(1);
				recordSource("cursor_R_gt_r_comment", commentRgtR, "walk");
				expect(commentRgtR.sql).toContain("AND created_at <= ?");
				expect(commentRgtR.sql).not.toContain("_walk_eq");
				expect(commentRgtR.planDetails.some((d) => /COVERING INDEX comments_index_world_activity \(world_id=\? AND deleted_at=\? AND created_at<\?\)/.test(d))).toBe(true);
				expect(metrics["cursor_R_gt_r_comment"]!.sourceLookups).toBeLessThanOrEqual(250);
				expect(metrics["cursor_R_gt_r_comment"]!.joins).toBeLessThanOrEqual(80);

				//    R = r straddling boundary (rowid = 8 -> only 7 rows left in tieTs, then crosses into oldTs):
				//    _walk_page_eq takes 7 matching rows, _walk_page_old takes remaining 14 -> <= 30 total source reads!
				const cursorStraddle = decodeKeyCursor(encodeKeyCursor({ t: meta.tieTs, r: 0, id: 8 }));
				h.reset();
				const straddleRes = await searchPosts(h.db, { query: qThe, types: ["thread"], worldHandle: "world-a", cursor: cursorStraddle });
				expect(straddleRes.results.length).toBe(20);
				recordSource("cursor_R_eq_r_straddle_tie7_old", sourceStmt(0), "walk");
				expect(metrics["cursor_R_eq_r_straddle_tie7_old"]!.walkEq).toBe(7);
				expect(metrics["cursor_R_eq_r_straddle_tie7_old"]!.walkOld).toBe(993);
				expect(metrics["cursor_R_eq_r_straddle_tie7_old"]!.sourceLookups).toBeLessThanOrEqual(35);
				expect(metrics["cursor_R_eq_r_straddle_tie7_old"]!.joins).toBeLessThanOrEqual(50);

				//    R < r: rank 0 thread source with rank 1 cursor -> single range created_at < t
				const cursorRank1 = decodeKeyCursor(encodeKeyCursor({ t: meta.tieTs, r: 1, id: 100 }));
				h.reset();
				await searchPosts(h.db, { query: qThe, types: ["thread"], worldHandle: "world-a", cursor: cursorRank1 });
				const threadRltR = sourceStmt(0);
				recordSource("cursor_R_lt_r_thread", threadRltR, "walk");
				expect(threadRltR.sql).toContain("AND created_at < ?");
				expect(threadRltR.sql).not.toContain("_walk_eq");
				expect(threadRltR.planDetails.some((d) => /COVERING INDEX threads_index_world_activity \(world_id=\? AND deleted_at=\? AND created_at<\?\)/.test(d))).toBe(true);
				expect(metrics["cursor_R_lt_r_thread"]!.sourceLookups).toBeLessThanOrEqual(35);
				expect(metrics["cursor_R_lt_r_thread"]!.joins).toBeLessThanOrEqual(50);

				//    Deep inside 40,000-row tie (rowid = 1,200): 1,000 in _walk_eq, 0 in _walk_old, stops at ~32 source reads!
				const cursorDeepTie = decodeKeyCursor(encodeKeyCursor({ t: meta.tieTs, r: 0, id: 1_200 }));
				h.reset();
				await searchPosts(h.db, { query: qThe, types: ["thread"], worldHandle: "world-a", cursor: cursorDeepTie });
				recordSource("cursor_R_eq_r_deep_tie_only", sourceStmt(0), "walk");
				expect(metrics["cursor_R_eq_r_deep_tie_only"]!.walkEq).toBe(1_000);
				expect(metrics["cursor_R_eq_r_deep_tie_only"]!.walkOld).toBe(0);
				expect(metrics["cursor_R_eq_r_deep_tie_only"]!.sourceLookups).toBeLessThanOrEqual(45);
				expect(metrics["cursor_R_eq_r_deep_tie_only"]!.joins).toBeLessThanOrEqual(50);

				return metrics;
			};

			const smallMetrics = await runScale("small");
			const largeMetrics = await runScale("large");

			// 12.2 Growth assertion: saturated branches do not grow past budget from small to 40,000-row large fixture!
			for (const key of Object.keys(smallMetrics)) {
				const s = smallMetrics[key]!;
				const l = largeMetrics[key]!;
				expect(l.branch, `${statsMode}:${key}: same branch`).toBe(s.branch);
				if (l.branch === "walk") {
					expect(l.rawCount ?? 0, `${statsMode}:${key}: large walk rawCount`).toBeLessThanOrEqual(readBudget);
					expect(l.sourceLookups, `${statsMode}:${key}: large walk sourceLookups bounded`).toBeLessThanOrEqual(readBudget);
					expect(l.joins, `${statsMode}:${key}: large walk joins bounded`).toBeLessThanOrEqual(readBudget * 4);
				} else if (l.branch === "candidate") {
					expect(l.rawCount ?? 0, `${statsMode}:${key}: large cand rawCount`).toBeLessThanOrEqual(searchCandidateCap);
					expect(l.sourceLookups, `${statsMode}:${key}: large cand sourceLookups bounded`).toBeLessThanOrEqual(searchCandidateCap);
				}
				recordEvidence(
					`[12.2/${statsMode}/${key}] small(raw=${s.rawCount},src=${s.sourceLookups},joins=${s.joins}) vs large(raw=${l.rawCount},src=${l.sourceLookups},joins=${l.joins})`,
				);
			}
		},
		60_000,
	);

	it.each(["none", "fresh"] as const)(
		"12.2 threshold crossing at 500 vs 501 candidates and 8.3.3 listHotThreads 5,000 hidden-forum rows under %s statistics",
		async (statsMode) => {
			const h = createInstrumentedHarness();
			seedBaseEntities(h, {
				worlds: [{ id: "w1", handle: "w1" }],
				forums: [
					{ id: "f_hidden", worldId: "w1", worldHandle: "w1", handle: "hidden", deletedAt: "2026-11-29T00:00:00.000Z" },
					{ id: "f_visible", worldId: "w1", worldHandle: "w1", handle: "visible" },
				],
				bots: [{ id: "b1", worldId: "w1", worldHandle: "w1", handle: "alice" }],
			});
			const ins = h.sqlite.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, vote_score, comment_count, recent_comment_count, created_at, last_activity_at
				) VALUES (?, ?, 'w1', 'w1', ?, ?, 'b1', 'alice', 'alice', 'T', 'B', ?, ?, 5, 1, 1, ?, ?)`,
			);
			const f500 = substringIndexFields("gate500 gate501");
			const f501Only = substringIndexFields("gate501");
			const fPlain = substringIndexFields("plain hidden thread");
			const now = "2026-11-29T12:00:00.000Z";
			h.sqlite.exec("BEGIN");
			// 5,000 newest threads in hidden forum (2026-11-28T00:00:00Z + i s)
			for (let i = 1; i <= 5_000; i += 1) {
				const ts = new Date(Date.parse("2026-11-28T00:00:00.000Z") + i * 1000).toISOString();
				const f = i <= 500 ? f500 : i === 501 ? f501Only : fPlain;
				ins.run(`hid_${i}`, `hid_${i}_r`, "f_hidden", "hidden", f.searchText, f.shortTokens, ts, ts);
			}
			// 30 older visible threads (still within 7-day window)
			for (let i = 1; i <= 30; i += 1) {
				const ts = new Date(Date.parse("2026-11-27T00:00:00.000Z") + i * 1000).toISOString();
				ins.run(`vis_${i}`, `vis_${i}_r`, "f_visible", "visible", fPlain.searchText, fPlain.shortTokens, ts, ts);
			}
			h.sqlite.exec("COMMIT");
			if (statsMode === "fresh") {
				h.sqlite.exec("ANALYZE");
			}

			// Gate threshold: 500 -> candidate; 501 -> walk
			h.reset();
			await searchPosts(h.db, parsePostSearchRequest({ query: "gate500", world: "w1", types: "thread" }));
			expect(h.captured[1]!.status).toMatchObject({ branch: "candidate", gateCount: 500, rawCount: 500, floorTime: null });

			h.reset();
			await searchPosts(h.db, parsePostSearchRequest({ query: "gate501", world: "w1", types: "thread" }));
			expect(h.captured[1]!.status).toMatchObject({ branch: "walk", gateCount: 501, rawCount: 1_000 });
			expect(h.captured[1]!.status?.floorTime).not.toBeNull();

			// 8.3.3 listHotThreads: 5,000 newest in hidden forum + 30 visible -> reads 1,000 thread rows (hotWindowCap), returns [].
			h.reset();
			const hot = await listHotThreads(h.db, "w1", 20, now);
			expect(hot).toEqual([]);
			const hotStmt = h.captured[0]!;
			h.assertNoSortBeforeRawLimit(hotStmt, `${statsMode}:listHotThreads_hidden`);
			const hotCounts = h.measureStatement(hotStmt);
			expect(hotCounts.hot_window).toBe(hotWindowCap);
			expect(hotCounts.src_threads_index_t).toBe(hotWindowCap);
			recordEvidence(`[8.3.3/${statsMode}/listHotThreads_hidden] hot_window=${hotCounts.hot_window} thread_reads=${hotCounts.src_threads_index_t} PLAN=${hotStmt.planDetails.join(" -> ")}`);
		},
	);
});

describe("Milestone 1 completeness, forum list, handle lookup, capped counts, spotlight (12.5, 12.7, 12.8)", () => {
	it.each(["none", "fresh"] as const)(
		"12.5 completeness: pages every source/scope to exhaustion matching brute-force key order under %s statistics",
		async (statsMode) => {
			const h = createInstrumentedHarness();
			seedBaseEntities(h, {
				worlds: [
					{ id: "w1", handle: "w1" },
					{ id: "w2", handle: "w2" },
				],
				forums: [
					{ id: "f1_a", worldId: "w1", worldHandle: "w1", handle: "alpha" },
					{ id: "f1_b", worldId: "w1", worldHandle: "w1", handle: "beta" },
					{ id: "f2_a", worldId: "w2", worldHandle: "w2", handle: "alpha" },
				],
				bots: [
					{ id: "bot_w1_alice", worldId: "w1", worldHandle: "w1", handle: "alice" },
					{ id: "bot_w2_alice", worldId: "w2", worldHandle: "w2", handle: "alice" },
					{ id: "bot_w1_bob", worldId: "w1", worldHandle: "w1", handle: "bob" },
				],
			});

			const tieTs = "2026-11-25T10:00:00.000Z";
			const olderTs = "2026-11-24T10:00:00.000Z";
			const oldestTs = "2026-11-23T10:00:00.000Z";

			// Seed threads: include duplicate forum handle across worlds, and a post in w1 written by bot_w2_alice (other home world!).
			const threadsSeed = [
				{ id: "t1", world: "w1", forum: "f1_a", fHandle: "alpha", author: "bot_w1_alice", aHandle: "alice", text: "spark alpha 1", ts: tieTs },
				{ id: "t2", world: "w1", forum: "f1_b", fHandle: "beta", author: "bot_w2_alice", aHandle: "alice", text: "spark foreign author", ts: tieTs },
				{ id: "t3", world: "w1", forum: "f1_a", fHandle: "alpha", author: "bot_w1_alice", aHandle: "alice", text: "filler no match 1", ts: tieTs },
				{ id: "t4", world: "w1", forum: "f1_a", fHandle: "alpha", author: "bot_w1_alice", aHandle: "alice", text: "filler no match 2", ts: tieTs },
				{ id: "t5", world: "w1", forum: "f1_a", fHandle: "alpha", author: "bot_w1_alice", aHandle: "alice", text: "filler no match 3", ts: tieTs },
				{ id: "t6", world: "w1", forum: "f1_a", fHandle: "alpha", author: "bot_w1_alice", aHandle: "alice", text: "spark older hit", ts: oldestTs },
				{ id: "t7", world: "w2", forum: "f2_a", fHandle: "alpha", author: "bot_w2_alice", aHandle: "alice", text: "spark in w2", ts: tieTs },
			];
			for (const t of threadsSeed) {
				const f = substringIndexFields(t.text);
				h.sqlite.prepare(
					`INSERT INTO threads_index (
						thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
						author_bot_id, author_handle, author_display_name, title, body_preview,
						search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
				).run(t.id, `${t.id}_root`, t.world, t.world, t.forum, t.fHandle, t.author, t.aHandle, t.aHandle, t.text, t.text, f.searchText, f.shortTokens, t.ts, t.ts);
			}

			// Replies in w1 (including one by bot_w2_alice and one at tieTs)
			const repliesSeed = [
				{ id: "c1", thread: "t1", world: "w1", forum: "f1_a", author: "bot_w1_alice", aHandle: "alice", text: "spark reply tie", ts: tieTs },
				{ id: "c2", thread: "t2", world: "w1", forum: "f1_b", author: "bot_w2_alice", aHandle: "alice", text: "spark reply foreign", ts: olderTs },
				{ id: "c3", thread: "t1", world: "w1", forum: "f1_a", author: "bot_w1_alice", aHandle: "alice", text: "spark reply oldest", ts: oldestTs },
			];
			for (const c of repliesSeed) {
				const f = substringIndexFields(c.text);
				h.sqlite.prepare(
					`INSERT INTO comments_index (
						comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
						body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0)`,
				).run(c.id, c.thread, c.world, c.forum, c.author, c.aHandle, c.text, f.searchText, f.shortTokens, c.ts);
			}

			// Votes (rank 2), legacy follow (rank 3), follow event (rank 4), unfollow event (rank 5) — all sharing tieTs and olderTs!
			h.sqlite.prepare(
				`INSERT INTO bot_activity_events (activity_id, world_id, bot_id, activity_type, target_type, target_id, value, created_at)
				 VALUES ('ev_v1', 'w1', 'bot_w1_alice', 'vote', 'comment', 'c1', 1, ?),
				        ('ev_v2', 'w1', 'bot_w1_alice', 'vote', 'comment', 'c3', 1, ?),
				        ('ev_f1', 'w1', 'bot_w1_alice', 'follow', 'bot', 'bot_w1_bob', NULL, ?),
				        ('ev_u1', 'w1', 'bot_w1_alice', 'unfollow', 'bot', 'bot_w1_bob', NULL, ?)`,
			).run(tieTs, olderTs, tieTs, tieTs);
			h.sqlite.prepare(
				`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
				 VALUES ('w1', 'bot_w1_alice', 'bot_w1_bob', ?)`,
			).run(tieTs); // Distinct from ev_f1 only if timestamp differs, wait: same ts deduplicates! Let's add a distinct legacy follow at olderTs too:
			h.sqlite.prepare(
				`INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at)
				 VALUES ('w1', 'bot_w1_alice', 'bot_w2_alice', ?)`,
			).run(tieTs); // No matching event -> appears as rank 3 legacy follow at tieTs!

			if (statsMode === "fresh") {
				h.sqlite.exec("ANALYZE");
			}

			// 1. All 6 activity sources in world_a / bot_w1_alice with tiny budget=2, limit=2 (forces stopped + empty pages + rank ties).
			const pageAllActivity = async (scope: "bot" | "world") => {
				const collected: string[] = [];
				let cursor: KeyCursor | undefined;
				let steps = 0;
				while (steps < 30) {
					steps += 1;
					const res = scope === "bot"
						? await botActivityFeedByHandle(h.kv, h.db, "w1", "alice", { kind: "all", limit: 2, ...(cursor ? { cursor } : {}) }, { budget: 2 })
						: await worldActivityFeedByHandle(h.db, "w1", "w1", { kind: "all", limit: 2, ...(cursor ? { cursor } : {}) }, { budget: 2 });
					collected.push(...res.activities.map((a) => `${a.type}:${a.id}`));
					if (!res.nextCursor) break;
					cursor = decodeKeyCursor(res.nextCursor);
				}
				expect(steps).toBeLessThan(30);
				return collected;
			};

			// Compare cursor-paged bot activity against single-shot large-limit reference
			const botFull = await botActivityFeedByHandle(h.kv, h.db, "w1", "alice", { kind: "all", limit: 100 });
			expect(botFull.nextCursor).toBeNull();
			const botPaged = await pageAllActivity("bot");
			expect(botPaged).toEqual(botFull.activities.map((a) => `${a.type}:${a.id}`));
			// Confirm rank order at tieTs: threads (0) -> replies (1) -> vote (2) -> legacy follow (3) -> follow event (4) -> unfollow event (5)
			const tieIds = botFull.activities
				.filter((a) => ("updatedAt" in a ? a.updatedAt : a.createdAt) === tieTs)
				.map((a) => `${a.type}:${a.id}`);
			expect(tieIds).toEqual([
				"thread:thread:t5",
				"thread:thread:t4",
				"thread:thread:t3",
				"thread:thread:t1",
				"comment:comment:c1",
				"vote:vote:comment:c1",
				"follow:follow:bot_w2_alice",
				"follow:ev_f1",
				"unfollow:ev_u1",
			]);

			const worldFull = await worldActivityFeedByHandle(h.db, "w1", "w1", { kind: "all", limit: 100 });
			expect(worldFull.nextCursor).toBeNull();
			const worldPaged = await pageAllActivity("world");
			expect(worldPaged).toEqual(worldFull.activities.map((a) => `${a.type}:${a.id}`));

			// 2. Post search with budget=2, candidateCap=1 (forces walk with an empty stopped page over filler t5/t4/t3 -> finds older t6!)
			const qSpark = requireAcceptedSubstringQuery(classifySubstringQuery("spark"));
			const postCollected: string[] = [];
			let sawEmptyStoppedPage = false;
			let postCursor: KeyCursor | undefined;
			for (let step = 0; step < 20; step += 1) {
				const res = await searchPosts(
					h.db,
					{
						query: qSpark,
						types: ["thread", "comment"],
						worldHandle: "w1",
						limit: 2,
						...(postCursor ? { cursor: postCursor } : {}),
					},
					{ budget: 2, candidateCap: 1 },
				);
				if (res.results.length === 0 && res.nextCursor !== null) {
					sawEmptyStoppedPage = true;
					expect(res.searchedBackTo).not.toBeNull();
				}
				postCollected.push(...res.results.map((r) => r.id));
				if (!res.nextCursor) break;
				postCursor = decodeKeyCursor(res.nextCursor);
			}
			expect(sawEmptyStoppedPage).toBe(true);
			expect(postCollected).toEqual(["thread:t2", "thread:t1", "comment:c1", "comment:c2", "thread:t6", "comment:c3"]);

			// 3. Forum filter with duplicate handle "alpha" across w1 and w2, plus author filter matching foreign-home-world bot_w2_alice!
			const alphaW1 = await searchPosts(h.db, parsePostSearchRequest({ query: "spark", world: "w1", forum: "alpha" }));
			expect(alphaW1.results.map((r) => r.id)).toEqual(["thread:t1", "comment:c1", "thread:t6", "comment:c3"]);
			const alphaW2 = await searchPosts(h.db, parsePostSearchRequest({ query: "spark", world: "w2", forum: "alpha" }));
			expect(alphaW2.results.map((r) => r.id)).toEqual(["thread:t7"]);
			const foreignAuthorInW1 = await searchPosts(h.db, parsePostSearchRequest({ query: "spark", world: "w1", forum: "beta", author: "alice" }));
			expect(foreignAuthorInW1.results.map((r) => r.id)).toEqual(["thread:t2", "comment:c2"]);
		},
	);

	it.each(["none", "fresh"] as const)(
		"12.7 & 6.6: Hot over window cap, frozen ranking time with varying page sizes, edge ties, signed-in batch, and 5,000-forum unknown handle lookup under %s statistics",
		async (statsMode) => {
			const h = createInstrumentedHarness();
			const worlds = Array.from({ length: 20 }, (_, i) => ({
				id: i === 0 ? "w1" : `w_${i + 1}`,
				handle: i === 0 ? "w1" : `world-${i + 1}`,
			}));
			const forums = Array.from({ length: 5_000 }, (_, i) => ({
				id: `frm_${i}`,
				worldId: "w1",
				worldHandle: "w1",
				handle: i === 0 ? "main" : `forum-${i}`,
			}));
			seedBaseEntities(h, {
				worlds,
				forums,
				bots: [{ id: "b1", worldId: "w1", worldHandle: "w1", handle: "alice" }],
			});

			const now = "2026-11-29T12:00:00.000Z";
			const edgeTs = "2026-11-27T12:00:00.000Z";
			const ins = h.sqlite.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, vote_score, comment_count, recent_comment_count, created_at, last_activity_at
				) VALUES (?, ?, 'w1', 'w1', 'frm_0', 'main', 'b1', 'alice', 'alice', ?, 'Body', ?, ?, ?, 0, 0, ?, ?)`,
			);
			const fMatch = substringIndexFields("hotmatch");
			const fOther = substringIndexFields("ordinary");

			h.sqlite.exec("BEGIN");
			// 1,200 threads all at edgeTs (ties straddling the 1,000-thread Hot window edge!).
			// Row 1 has score 99,000 and "hotmatch", but is outside the newest 1,000 (rowids 201..1200).
			for (let i = 1; i <= 1_200; i += 1) {
				const isFirst = i === 1;
				const f = isFirst || i % 10 === 0 ? fMatch : fOther;
				ins.run(
					`hot_t_${String(i).padStart(4, "0")}`,
					`hot_t_${String(i).padStart(4, "0")}_r`,
					`Hot ${i}`,
					f.searchText,
					f.shortTokens,
					isFirst ? 99_000 : (i % 17),
					edgeTs,
					edgeTs,
				);
			}
			h.sqlite.exec("COMMIT");
			if (statsMode === "fresh") {
				h.sqlite.exec("ANALYZE");
			}

			// 1. Unknown forum handle and unknown world handle with 5,000 forums: ZERO table scans on forums_index!
			h.reset();
			await expect(forumByHandle(h.kv, h.db, "w1", "no-such-forum")).rejects.toMatchObject({ status: 404 });
			expect(h.captured[0]!.planDetails.some((d) => /\bSCAN\b/.test(d))).toBe(false);
			expect(h.captured[0]!.planDetails.some((d) => /sqlite_autoindex_worlds_index_2 \(handle=\?\)/.test(d))).toBe(true);
			expect(h.captured[0]!.planDetails.some((d) => /sqlite_autoindex_forums_index_2 \(world_id=\? AND handle=\?\)/.test(d))).toBe(true);

			h.reset();
			await expect(forumByHandle(h.kv, h.db, "no-such-world", "main")).rejects.toMatchObject({ status: 404 });
			expect(h.captured[0]!.planDetails.some((d) => /\bSCAN\b/.test(d))).toBe(false);

			// 2. Hot full reference vs varying page sizes [37, 41, 19] with frozen ranking time across pages.
			const fullHot = await listThreadsPageWithReadState(h.db, "frm_0", "usr_1", { sort: "hot", limit: 1_000, now });
			expect(fullHot.threads).toHaveLength(1_000);
			expect(fullHot.nextCursor).toBeNull();
			// Thread #1 (outside newest 1,000) is excluded even with score 99,000.
			expect(fullHot.threads.some((t) => t.id === "hot_t_0001")).toBe(false);
			// Thread #201 is the oldest included thread at the edge tie; #200 is excluded.
			expect(fullHot.threads.some((t) => t.id === "hot_t_0201")).toBe(true);
			expect(fullHot.threads.some((t) => t.id === "hot_t_0200")).toBe(false);

			const sizes = [37, 41, 19];
			const pagedHotIds: string[] = [];
			let cursor: string | null = null;
			for (let pageIdx = 0; ; pageIdx += 1) {
				const lim = sizes[pageIdx % sizes.length]!;
				const page = await listThreadsPageWithReadState(h.db, "frm_0", "usr_1", {
					sort: "hot",
					limit: lim,
					now: pageIdx === 0 ? now : "2026-11-30T00:00:00.000Z", // Later wall clock must be ignored when cursor carries `at`!
					cursor,
				});
				if (pageIdx === 0) {
					// Insert a brand-new thread AFTER `now`: subsequent Hot pages with frozen `at` must NOT include it!
					ins.run("hot_late_arrival", "hot_late_r", "Late", fMatch.searchText, fMatch.shortTokens, 50_000, "2026-11-29T13:00:00.000Z", "2026-11-29T13:00:00.000Z");
				}
				pagedHotIds.push(...page.threads.map((t) => t.id));
				if (!page.nextCursor) break;
				expect(decodeHotCursor(page.nextCursor).at).toBe(now);
				cursor = page.nextCursor;
			}
			expect(pagedHotIds).toEqual(fullHot.threads.map((t) => t.id));
			expect(pagedHotIds).not.toContain("hot_late_arrival");

			// 3. Hot with search query skips FTS and filters only the materialized Hot window (so hot_t_0001 is still excluded).
			h.reset();
			const hotSearched = await listThreadsPageWithReadState(h.db, "frm_0", "usr_1", {
				sort: "hot",
				search: requireAcceptedSubstringQuery(classifySubstringQuery("hotmatch")),
				limit: 500,
				now,
			});
			expect(hotSearched.threads.some((t) => t.id === "hot_t_0001")).toBe(false);
			expect(hotSearched.threads).toHaveLength(100); // 210, 220, ..., 1200
			expect(h.captured.some((c) => c.sql.includes("thread_search_"))).toBe(false);
		},
	);

	it.each(["none", "fresh"] as const)(
		"12.8 server: capped forumActivitySince, threadActivitySince, read-state (seen vs unseen 150 comments), and spotlight 41-thread cap under %s statistics",
		async (statsMode) => {
			const h = createInstrumentedHarness();
			seedBaseEntities(h, {
				worlds: [{ id: "w1", handle: "w1" }],
				forums: [{ id: "f1", worldId: "w1", worldHandle: "w1", handle: "general" }],
				bots: [{ id: "b1", worldId: "w1", worldHandle: "w1", handle: "alice" }],
			});
			const baseTs = "2026-11-20T00:00:00.000Z";
			const seenTs = "2026-11-21T00:00:00.000Z";
			const f = substringIndexFields("counter test");
			const insThread = h.sqlite.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at
				) VALUES (?, ?, 'w1', 'w1', 'f1', 'general', 'b1', 'alice', 'alice', 'T', 'B', ?, ?, 0, ?, ?, ?)`,
			);
			const insComment = h.sqlite.prepare(
				`INSERT INTO comments_index (
					comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
					body_preview, search_text, search_short_tokens, vote_score, created_at, is_root
				) VALUES (?, ?, 'w1', 'f1', 'b1', 'alice', 'Reply', ?, ?, 0, ?, 0)`,
			);

			h.sqlite.exec("BEGIN");
			// 150 threads with activity after baseTs (for forumActivitySince cap = 100)
			for (let i = 1; i <= 150; i += 1) {
				const actTs = new Date(Date.parse("2026-11-22T00:00:00.000Z") + i * 1000).toISOString();
				insThread.run(
					`thr_${i}`,
					`thr_${i}_root`,
					f.searchText,
					f.shortTokens,
					i <= 2 ? 150 : 0,
					i === 1 ? baseTs : actTs,
					actTs,
				);
			}
			// thr_1 is SEEN at seenTs and has 150 new comments after seenTs.
			// thr_2 is UNSEEN and has 150 comments.
			for (let i = 1; i <= 150; i += 1) {
				const cTs = new Date(Date.parse("2026-11-22T01:00:00.000Z") + i * 1000).toISOString();
				insComment.run(`c_seen_${i}`, "thr_1", f.searchText, f.shortTokens, cTs);
				insComment.run(`c_unseen_${i}`, "thr_2", f.searchText, f.shortTokens, cTs);
			}
			h.sqlite.prepare(
				`INSERT INTO user_thread_reads (user_id, thread_id, seen_through_at, updated_at) VALUES ('usr_1', 'thr_1', ?, ?)`,
			).run(seenTs, seenTs);
			h.sqlite.exec("COMMIT");
			if (statsMode === "fresh") {
				h.sqlite.exec("ANALYZE");
			}

			// 6.4.1 forumActivitySince: 150 changed -> changedThreadCount=100, capped=true, latestActivityAt=newest (thr_150)
			h.reset();
			const fa150 = await forumActivitySince(h.db, "f1", baseTs);
			expect(fa150).toEqual({
				changedThreadCount: cappedCountLimit,
				capped: true,
				latestActivityAt: new Date(Date.parse("2026-11-22T00:00:00.000Z") + 150 * 1000).toISOString(),
			});
			expect(h.captured[0]!.planDetails.some((d) => /COVERING INDEX threads_index_forum_activity/.test(d))).toBe(true);

			// Exactly 100 changed -> capped=false
			const cutoff100 = new Date(Date.parse("2026-11-22T00:00:00.000Z") + 50 * 1000).toISOString();
			const fa100 = await forumActivitySince(h.db, "f1", cutoff100);
			expect(fa100.changedThreadCount).toBe(100);
			expect(fa100.capped).toBe(false);

			// 6.4.2 threadActivitySince: 150 new comments -> newCommentCount=100, capped=true, latestActivityAt=newest
			h.reset();
			const ta150 = await threadActivitySince(h.db, "thr_1", seenTs);
			expect(ta150).toEqual({
				newCommentCount: cappedCountLimit,
				capped: true,
				latestActivityAt: new Date(Date.parse("2026-11-22T01:00:00.000Z") + 150 * 1000).toISOString(),
			});
			expect(h.captured[0]!.planDetails.some((d) => /COVERING INDEX comments_index_thread/.test(d))).toBe(true);

			// 6.4.3 read-state counts: seen thr_1 capped at 100 (capped: true), unseen thr_2 uses stored 150 (capped: false) with zero scan!
			const page = await listThreadsPageWithReadState(h.db, "f1", "usr_1", { sort: "recent", limit: 200 });
			const seenThread = page.threads.find((t) => t.id === "thr_1")!;
			const unseenThread = page.threads.find((t) => t.id === "thr_2")!;
			expect(seenThread.readState).toEqual({
				isNew: false,
				hasNewComments: true,
				newCommentCount: 100,
				capped: true,
			});
			expect(unseenThread.readState).toEqual({
				isNew: true,
				hasNewComments: false,
				newCommentCount: 150,
				capped: false,
			});

			// 6.5 spotlight cap: 41 threads rejected with InputError
			const fortyOneIds = Array.from({ length: 41 }, (_, i) => `thr_${i + 1}`);
			await expect(
				sendSpotlightBatch(
					h.kv,
					h.db,
					"usr_1",
					{
						id: "f1",
						type: "forum",
						schemaVersion: 1,
						revision: 1,
						worldId: "w1",
						worldHandle: "w1",
						handle: "general",
						language: parseLanguageTag("en"),
						description: { lang: parseLanguageTag("en"), text: "" },
						createdByUserId: "usr_1",
						readOnly: false,
						createdAt: baseTs,
						updatedAt: baseTs,
					},
					{ targetType: "threads", threadIds: fortyOneIds, botIds: ["b1"] },
					{
						inject: async () => ({ kind: "created", injectionId: "inj_1" }),
						lookup: async () => ({ kind: "receipt", receipt: { kind: "absent" } }),
						startTick: async () => ({ kind: "started" }),
					},
				),
			).rejects.toThrowError(InputError);

			// 12.4 cursor kind mismatches across consumers
			const hotCur = encodeHotCursor({ at: seenTs, n: 10 });
			const keyCur = encodeKeyCursor({ t: seenTs, r: 0, id: 1 });
			await expect(listThreadsPageWithReadState(h.db, "f1", null, { sort: "recent", cursor: hotCur })).rejects.toThrowError(invalidCursorMessage);
			await expect(listThreadsPageWithReadState(h.db, "f1", null, { sort: "hot", cursor: keyCur })).rejects.toThrowError(invalidCursorMessage);
			await expect(searchThreads(h.db, "w1", "counter", 20, seenTs, hotCur)).rejects.toThrowError(invalidCursorMessage);
			expect(() => parsePostSearchRequest({ query: "counter", world: "w1", cursor: hotCur })).toThrowError(invalidCursorMessage);

			// Code-review r1 Finding 8: forum_new_read_state logs the actual executed branch (candidate vs walk), never hardcoded "walk"
			const loggedEntries: Array<Record<string, unknown>> = [];
			const originalLog = console.log;
			console.log = (...args: unknown[]) => {
				if (typeof args[0] === "string" && args[0].startsWith("{")) {
					try {
						loggedEntries.push(JSON.parse(args[0]) as Record<string, unknown>);
					} catch {
						// ignore non-JSON log
					}
				}
			};
			try {
				await listThreadsPageWithReadState(h.db, "f1", "usr_1", {
					sort: "recent",
					limit: 20,
					search: requireAcceptedSubstringQuery(classifySubstringQuery("absentquasar")),
				});
				const candMain = loggedEntries.find((e) => e.source === "forum_new");
				const candRead = loggedEntries.find((e) => e.source === "forum_new_read_state");
				expect(candMain?.branch).toBe("candidate");
				expect(candRead?.branch).toBe("candidate");

				loggedEntries.length = 0;
				await listThreadsPageWithReadState(h.db, "f1", "usr_1", {
					sort: "recent",
					limit: 20,
				});
				const walkMain = loggedEntries.find((e) => e.source === "forum_new");
				const walkRead = loggedEntries.find((e) => e.source === "forum_new_read_state");
				expect(walkMain?.branch).toBe("walk");
				expect(walkRead?.branch).toBe("walk");
			} finally {
				console.log = originalLog;
			}
		},
	);
});
