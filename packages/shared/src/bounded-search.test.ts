import { describe, expect, it } from "vitest";
import {
	compareReadKeys,
	decodeHotCursor,
	decodeKeyCursor,
	encodeHotCursor,
	encodeKeyCursor,
	hotWindowCap,
	invalidCursorMessage,
	mergeBoundedSources,
	probeTerms,
	readBudget,
	searchCandidateCap,
	type BoundedReadSourceOutcome,
	type KeyCursor,
	type ReadKey,
	type SourceRank,
} from "./bounded-search";
import { classifySubstringQuery, requireAcceptedSubstringQuery } from "./indexed-substring-search";
import { InputError } from "./validation";

function base64Url(json: unknown): string {
	return Buffer.from(JSON.stringify(json), "utf8").toString("base64url");
}

describe("bounded-search constants and cursor codec (3.2, 3.13)", () => {
	it("exports the spec constants", () => {
		expect(searchCandidateCap).toBe(500);
		expect(readBudget).toBe(1_000);
		expect(hotWindowCap).toBe(1_000);
	});

	it("roundtrips valid key and Hot cursors", () => {
		for (const rank of [0, 1, 2, 3, 4, 5] as const) {
			const encoded = encodeKeyCursor({ t: "2026-11-30T04:40:00.123Z", r: rank, id: 42 });
			expect(decodeKeyCursor(encoded)).toEqual({
				v: 1,
				k: "key",
				t: "2026-11-30T04:40:00.123Z",
				r: rank,
				id: 42,
			});
		}
		for (const n of [0, 40, hotWindowCap]) {
			const encoded = encodeHotCursor({ at: "2026-11-30T04:40:00.000Z", n });
			expect(decodeHotCursor(encoded)).toEqual({
				v: 1,
				k: "hot",
				at: "2026-11-30T04:40:00.000Z",
				n,
			});
		}
	});

	it("rejects kind mismatches and malformed cursors with InputError", () => {
		const validKey = encodeKeyCursor({ t: "2026-11-30T04:40:00.000Z", r: 0, id: 1 });
		const validHot = encodeHotCursor({ at: "2026-11-30T04:40:00.000Z", n: 20 });

		expect(() => decodeKeyCursor(validHot)).toThrowError(InputError);
		expect(() => decodeKeyCursor(validHot)).toThrowError(invalidCursorMessage);
		expect(() => decodeHotCursor(validKey)).toThrowError(InputError);
		expect(() => decodeHotCursor(validKey)).toThrowError(invalidCursorMessage);

		const badKeyCursors = [
			"",
			"   ",
			"!!!not-base64url!!!",
			`${validKey}=`,
			"a".repeat(600),
			Buffer.from([0xff, 0xfe]).toString("base64url"),
			Buffer.from("not-json", "utf8").toString("base64url"),
			base64Url([]),
			base64Url(null),
			base64Url({ v: 2, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: 1 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00Z", r: 0, id: 1 }), // missing .sss
			base64Url({ v: 1, k: "key", t: "2026-02-30T04:40:00.000Z", r: 0, id: 1 }), // invalid calendar date
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: -1, id: 1 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 6, id: 1 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 1.5, id: 1 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: 0 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: -5 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: 1.5 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: Number.MAX_SAFE_INTEGER + 1 }),
			base64Url({ v: 1, k: "key", t: "2026-11-30T04:40:00.000Z", r: 0, id: 1, extra: true }),
		];
		for (const bad of badKeyCursors) {
			expect(() => decodeKeyCursor(bad), `key cursor: ${bad}`).toThrowError(InputError);
			expect(() => decodeKeyCursor(bad), `key cursor msg: ${bad}`).toThrowError(invalidCursorMessage);
		}

		const badHotCursors = [
			"",
			base64Url({ v: 2, k: "hot", at: "2026-11-30T04:40:00.000Z", n: 0 }),
			base64Url({ v: 1, k: "hot", at: "2026-11-30", n: 0 }),
			base64Url({ v: 1, k: "hot", at: "2026-02-30T00:00:00.000Z", n: 0 }),
			base64Url({ v: 1, k: "hot", at: "2026-11-30T04:40:00.000Z", n: -1 }),
			base64Url({ v: 1, k: "hot", at: "2026-11-30T04:40:00.000Z", n: hotWindowCap + 1 }),
			base64Url({ v: 1, k: "hot", at: "2026-11-30T04:40:00.000Z", n: 1.5 }),
			base64Url({ v: 1, k: "hot", at: "2026-11-30T04:40:00.000Z", n: 0, extra: "nope" }),
		];
		for (const bad of badHotCursors) {
			expect(() => decodeHotCursor(bad), `hot cursor: ${bad}`).toThrowError(InputError);
			expect(() => decodeHotCursor(bad), `hot cursor msg: ${bad}`).toThrowError(invalidCursorMessage);
		}
	});
});

describe("probeTerms (3.3)", () => {
	const accepted = (raw: string) => requireAcceptedSubstringQuery(classifySubstringQuery(raw));

	it("returns one encoded token for short queries including a single emoji", () => {
		expect(probeTerms(accepted("ab"))).toEqual(["x6162"]);
		expect(probeTerms(accepted("😀"))).toEqual(["xf09f9880"]);
		expect(probeTerms(accepted("😀a"))).toEqual(["xf09f988061"]);
	});

	it("selects deduplicated first, middle, and last trigrams by code points and quotes literals", () => {
		expect(probeTerms(accepted("abc"))).toEqual(['"abc"']);
		expect(probeTerms(accepted("abcd"))).toEqual(['"abc"', '"bcd"']);
		expect(probeTerms(accepted("abcde"))).toEqual(['"abc"', '"bcd"', '"cde"']);
		expect(probeTerms(accepted("abcdefghi"))).toEqual(['"abc"', '"def"', '"ghi"']);
		expect(probeTerms(accepted("aaaaaa"))).toEqual(['"aaa"']);
		expect(probeTerms(accepted('a"b"c'))).toEqual(['"a""b"', '"""b"""', '"b""c"']);
		expect(probeTerms(accepted("a*b*c"))).toEqual(['"a*b"', '"*b*"', '"b*c"']);
		// Astral emoji count as 1 code point each, never split across surrogate halves.
		expect(probeTerms(accepted("😀😁😂😃😄"))).toEqual(['"😀😁😂"', '"😁😂😃"', '"😂😃😄"']);
	});
});

describe("mergeBoundedSources exhaustive property check (3.8, 3.11)", () => {
	type SimRow = { t: string; r: SourceRank; id: number; match: boolean };
	const times = ["2026-01-01T00:00:01.000Z", "2026-01-01T00:00:02.000Z"] as const;

	function eligible(row: SimRow, cursor: KeyCursor | null): boolean {
		if (!cursor) return true;
		if (row.r > cursor.r) return row.t <= cursor.t;
		if (row.r < cursor.r) return row.t < cursor.t;
		return row.t < cursor.t || (row.t === cursor.t && row.id < cursor.id);
	}

	function bruteForce(sources: readonly SimRow[][], cursor: KeyCursor | null): SimRow[] {
		return sources
			.flat()
			.filter((row) => row.match && eligible(row, cursor))
			.sort((a, b) => compareReadKeys(a, b));
	}

	function runStep(
		sources: readonly SimRow[][],
		plans: readonly ("walk" | "candidate")[],
		budget: number,
		limit: number,
		cursor: KeyCursor | null,
	) {
		const outcomes: BoundedReadSourceOutcome<SimRow>[] = sources.map((rows, index) => {
			const rank = index as SourceRank;
			const elig = rows.filter((row) => eligible(row, cursor)).sort((a, b) => compareReadKeys(a, b));
			const plan = plans[index]!;
			const read = plan === "walk" ? elig.slice(0, budget) : elig;
			const floor: ReadKey | null = plan === "walk" && read.length === budget
				? { t: read[read.length - 1]!.t, r: rank, id: read[read.length - 1]!.id }
				: null;
			const hits = read.filter((row) => row.match).slice(0, limit + 1);
			return {
				rank,
				items: hits.map((row) => ({ item: row, key: { t: row.t, r: rank, id: row.id } })),
				status: {
					rank,
					branch: plan,
					gateCount: plan === "candidate" ? read.length : 501,
					gatePostings: plan === "candidate" ? read.length : 501,
					rawCount: read.length,
					floor,
				},
			};
		});
		return mergeBoundedSources(outcomes, limit);
	}

	it("never drops, duplicates, reorders, or stalls across 10,000+ two-source and mixed-plan cases", () => {
		// Generate single-source configurations with 0..3 rows, rowids 1..3, 2 timestamps, match bits.
		const singleSourceOptions: SimRow[][] = [[]];
		for (const ids of [[1], [2], [1, 2], [1, 3], [1, 2, 3]]) {
			const n = ids.length;
			for (let tMask = 0; tMask < (1 << n); tMask += 1) {
				for (let mMask = 0; mMask < (1 << n); mMask += 1) {
					const rows: SimRow[] = [];
					for (let i = 0; i < n; i += 1) {
						rows.push({
							t: times[(tMask >> i) & 1]!,
							r: 0,
							id: ids[i]!,
							match: Boolean((mMask >> i) & 1),
						});
					}
					singleSourceOptions.push(rows);
				}
			}
		}

		// Sample deterministically across all combinations (covering ties, empty pages, full+stopped boundaries).
		const sampleA = singleSourceOptions.filter((_, idx) => idx % 3 === 0);
		const sampleB = singleSourceOptions.filter((_, idx) => idx % 5 === 0);
		let cases = 0;
		for (const a of sampleA) {
			for (const bBase of sampleB) {
				const b = bBase.map((row) => ({ ...row, r: 1 as SourceRank }));
				const sources = [a, b];
				const expected = bruteForce(sources, null);
				for (const plans of [["walk", "walk"], ["walk", "candidate"], ["candidate", "walk"], ["candidate", "candidate"]] as const) {
					for (const budget of [1, 2, 3]) {
						for (const limit of [1, 2]) {
							cases += 1;
							let cursor: KeyCursor | null = null;
							const collected: SimRow[] = [];
							let steps = 0;
							while (steps < 25) {
								steps += 1;
								const res = runStep(sources, plans, budget, limit, cursor);
								const oracle = bruteForce(sources, cursor);
								expect(res.items).toEqual(oracle.slice(0, res.items.length));
								collected.push(...res.items);
								if (res.nextCursor === null) {
									expect(res.searchedBackTo).toBeNull();
									break;
								}
								const nextDecoded = decodeKeyCursor(res.nextCursor);
								if (cursor !== null) {
									expect(compareReadKeys(nextDecoded, cursor)).toBeGreaterThan(0);
								}
								cursor = nextDecoded;
							}
							expect(steps).toBeLessThan(25);
							expect(collected).toEqual(expected);
						}
					}
				}
			}
		}
		expect(cases).toBeGreaterThan(10_000);
	});

	it("returns searchedBackTo on an empty stopped page and advances cleanly across a rank tie", () => {
		const s0: SimRow[] = [
			{ t: times[1], r: 0, id: 3, match: false },
			{ t: times[0], r: 0, id: 2, match: true },
		];
		const s1: SimRow[] = [
			{ t: times[1], r: 1, id: 3, match: true },
			{ t: times[0], r: 1, id: 1, match: true },
		];
		const page1 = runStep([s0, s1], ["walk", "walk"], 1, 1, null);
		expect(page1.items).toEqual([]);
		expect(page1.searchedBackTo).toBe(times[1]);
		expect(page1.nextCursor).not.toBeNull();
		expect(decodeKeyCursor(page1.nextCursor!)).toEqual({ v: 1, k: "key", t: times[1], r: 0, id: 3 });

		const page2 = runStep([s0, s1], ["walk", "walk"], 1, 1, decodeKeyCursor(page1.nextCursor!));
		expect(page2.items).toEqual([s1[0]]);
		// Both sources hit budget=1 with <= limit hits, so page2 stops at s1's floor.
		expect(page2.searchedBackTo).toBe(times[1]);
		expect(decodeKeyCursor(page2.nextCursor!)).toEqual({ v: 1, k: "key", t: times[1], r: 1, id: 3 });

		const page3 = runStep([s0, s1], ["walk", "walk"], 1, 1, decodeKeyCursor(page2.nextCursor!));
		expect(page3.items).toEqual([s0[1]]);
		expect(decodeKeyCursor(page3.nextCursor!)).toEqual({ v: 1, k: "key", t: times[0], r: 0, id: 2 });

		const page4 = runStep([s0, s1], ["walk", "walk"], 1, 1, decodeKeyCursor(page3.nextCursor!));
		expect(page4.items).toEqual([s1[1]]);
		// s1 hit budget=1 on its final row, so one final step confirms exhaustion.
		expect(decodeKeyCursor(page4.nextCursor!)).toEqual({ v: 1, k: "key", t: times[0], r: 1, id: 1 });

		const page5 = runStep([s0, s1], ["walk", "walk"], 1, 1, decodeKeyCursor(page4.nextCursor!));
		expect(page5.items).toEqual([]);
		expect(page5.nextCursor).toBeNull();
		expect(page5.searchedBackTo).toBeNull();
	});
});
