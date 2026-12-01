/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { probeTerms } from "./bounded-search";
import { classifySubstringQuery, substringIndexFields } from "./indexed-substring-search";

const migrationDirectory = fileURLToPath(new URL("../../../migrations/", import.meta.url));
const dbs: DatabaseSync[] = [];

afterEach(() => {
	for (const db of dbs.splice(0)) {
		db.close();
	}
});

function createMigratedSqlite(): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	dbs.push(db);
	for (const file of readdirSync(migrationDirectory).filter((file) => file.endsWith(".sql")).sort()) {
		db.exec(readFileSync(`${migrationDirectory}/${file}`, "utf8"));
	}
	return db;
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("superset rule and NUL writer property tests (3.9.1, 3.9.7)", () => {
	it("satisfies the superset rule across generated NUL, emoji, combining marks, case, and short/trigram boundaries", () => {
		const db = createMigratedSqlite();
		const now = "2026-11-30T00:00:00.000Z";
		const alphabet = [
			"a", "b", "C", "D", "z", "0", " ", "\u0000", "\n", "\u00a0",
			'"', "*", "^", "e\u0301", "İ", "Ä", "ß", "Ω", "😀", "🔥", "界",
		];
		const rand = mulberry32(0x5eed1234);

		const fixedSamples = [
			"red\u0000fox",
			"red\u0000ox",
			"\u0000leading\u0000trailing\u0000",
			"😀\u0000🔥\u0000😀😁😂",
			'Quote "abc" *star* AND OR NOT ^caret^',
			"Café e\u0301 İ Ä ß ΟΣΑ",
			"ab\u0000cd\u0000ef\u0000gh",
			"   \u0000   ",
			"a\u0000b",
		];

		const generatedSamples: string[] = [...fixedSamples];
		for (let s = 0; s < 60; s += 1) {
			const len = 3 + Math.floor(rand() * 20);
			let text = "";
			for (let i = 0; i < len; i += 1) {
				text += alphabet[Math.floor(rand() * alphabet.length)]!;
			}
			generatedSamples.push(text);
		}

		const insertThread = db.prepare(`
			INSERT INTO threads_index (
				thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
				author_bot_id, author_handle, author_display_name, title, body_preview,
				search_text, search_short_tokens, created_at, last_activity_at
			) VALUES (?, ?, 'w1', 'w1', 'f1', 'f1', 'b1', 'b1', 'Bot', ?, ?, ?, ?, ?, ?)
		`);
		const insertComment = db.prepare(`
			INSERT INTO comments_index (
				comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
				body_preview, search_text, search_short_tokens, created_at, is_root
			) VALUES (?, ?, 'w1', 'f1', 'b1', 'b1', ?, ?, ?, ?, 0)
		`);

		const rows: Array<{ rowid: number; raw: string; searchText: string }> = [];
		db.exec("BEGIN");
		for (let i = 0; i < generatedSamples.length; i += 1) {
			const raw = generatedSamples[i]!;
			const fields = substringIndexFields(raw);
			expect(fields.searchText).not.toContain("\u0000");
			const threadId = `thr_${i}`;
			const info = insertThread.run(threadId, `${threadId}_root`, raw, raw, fields.searchText, fields.shortTokens, now, now);
			const commentInfo = insertComment.run(`cmt_${i}`, threadId, raw, fields.searchText, fields.shortTokens, now);
			expect(Number(info.lastInsertRowid)).toBe(Number(commentInfo.lastInsertRowid));
			rows.push({ rowid: Number(info.lastInsertRowid), raw, searchText: fields.searchText });
		}
		db.exec("COMMIT");

		// Collect candidate queries covering 1, 2, 3, 4, 5, 8 code-point slices from stored searchText + fixed queries.
		const queryStrings = new Set<string>([
			"d f",
			"fox",
			"ox",
			"😀",
			"😀🔥",
			"😀😁😂",
			"e\u0301",
			"İ",
			"Ä",
			'"abc"',
			"*star*",
			"leading",
			"trailing",
		]);
		for (const row of rows) {
			const cps = [...row.searchText];
			for (const sliceLen of [1, 2, 3, 4, 5, 8]) {
				if (cps.length < sliceLen) continue;
				for (const start of [0, Math.floor((cps.length - sliceLen) / 2), cps.length - sliceLen]) {
					queryStrings.add(cps.slice(start, start + sliceLen).join(""));
				}
			}
		}

		let checkedAcceptedQueries = 0;
		for (const rawQuery of queryStrings) {
			const classified = classifySubstringQuery(rawQuery);
			if (classified.kind !== "accepted") {
				continue;
			}
			checkedAcceptedQueries += 1;
			const query = classified.query;
			const probes = probeTerms(query);
			expect(probes.length).toBeGreaterThanOrEqual(1);
			expect(probes.length).toBeLessThanOrEqual(3);

			const threadTruth = new Set(
				db
					.prepare(`SELECT rowid FROM threads_index WHERE instr(search_text, ?) > 0`)
					.all(query.text)
					.map((r) => Number(r.rowid)),
			);
			const commentTruth = new Set(
				db
					.prepare(`SELECT rowid FROM comments_index WHERE is_root = 0 AND instr(search_text, ?) > 0`)
					.all(query.text)
					.map((r) => Number(r.rowid)),
			);
			expect(threadTruth).toEqual(commentTruth);

			const threadFts = query.kind === "trigram" ? "thread_search_trigrams" : "thread_search_short";
			const commentFts = query.kind === "trigram" ? "comment_search_trigrams" : "comment_search_short";

			for (const probe of probes) {
				const threadCandidates = new Set(
					db
						.prepare(`SELECT rowid FROM ${threadFts} WHERE ${threadFts} MATCH ?`)
						.all(probe)
						.map((r) => Number(r.rowid)),
				);
				const commentCandidates = new Set(
					db
						.prepare(`SELECT rowid FROM ${commentFts} WHERE ${commentFts} MATCH ?`)
						.all(probe)
						.map((r) => Number(r.rowid)),
				);
				for (const id of threadTruth) {
					expect(threadCandidates.has(id), `thread superset violation: query=${JSON.stringify(query.text)} probe=${probe} rowid=${id}`).toBe(true);
				}
				for (const id of commentTruth) {
					expect(commentCandidates.has(id), `comment superset violation: query=${JSON.stringify(query.text)} probe=${probe} rowid=${id}`).toBe(true);
				}
			}
		}
		expect(checkedAcceptedQueries).toBeGreaterThan(200);
	});

	it("keeps migration 0073 triggers rejecting NULL search_short_tokens on searchable rows", () => {
		const db = createMigratedSqlite();
		const now = "2026-11-30T00:00:00.000Z";
		expect(() =>
			db.prepare(`
				INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, created_at, last_activity_at
				) VALUES ('t_bad', 't_bad_root', 'w1', 'w1', 'f1', 'f1', 'b1', 'b1', 'Bot', 'Hi', 'Hi', 'hi', NULL, ?, ?)
			`).run(now, now),
		).toThrow();
		expect(() =>
			db.prepare(`
				INSERT INTO comments_index (
					comment_id, thread_id, world_id, forum_id, author_bot_id, author_handle,
					body_preview, search_text, search_short_tokens, created_at, is_root
				) VALUES ('c_bad', 't_bad', 'w1', 'f1', 'b1', 'b1', 'Hi', 'hi', NULL, ?, 0)
			`).run(now),
		).toThrow();
	});
});
