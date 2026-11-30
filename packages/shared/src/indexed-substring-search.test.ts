import { describe, expect, it } from "vitest";
import {
	classifySubstringQuery,
	compareUtf8Bytes,
	d1MaxLikePatternBytes,
	escapeLike,
	likePatternWithinD1Limit,
	normalizeProfileSearchQuery,
	requireAcceptedSubstringQuery,
	requiredSubstringSearchQuery,
	substringCandidateFromSql,
	substringIndexFields,
	substringResidualSql,
	utf8ByteLength,
} from "./indexed-substring-search";
import { InputError } from "./validation";

describe("classifySubstringQuery", () => {
	it("classifies absent, empty, too_short, invalid, and accepted inputs", () => {
		expect(classifySubstringQuery(undefined)).toEqual({ kind: "absent" });
		expect(classifySubstringQuery(null)).toEqual({ kind: "absent" });
		expect(classifySubstringQuery("")).toEqual({ kind: "absent" });
		expect(classifySubstringQuery("   \t\n  ")).toEqual({ kind: "empty" });
		expect(classifySubstringQuery("a")).toEqual({ kind: "too_short" });
		expect(classifySubstringQuery("  a  ")).toEqual({ kind: "too_short" });
		expect(classifySubstringQuery("\u0000")).toEqual({ kind: "invalid" });
		expect(classifySubstringQuery("\u0000ab")).toEqual({ kind: "invalid" });
		expect(classifySubstringQuery("a\u0000b")).toEqual({ kind: "invalid" });
		expect(classifySubstringQuery("ab\u0000")).toEqual({ kind: "invalid" });

		const shortAscii = classifySubstringQuery("  AB  ");
		expect(shortAscii.kind).toBe("accepted");
		if (shortAscii.kind === "accepted") {
			expect(shortAscii.query.kind).toBe("short");
			expect(shortAscii.query.text).toBe("ab");
		}

		const trigram = classifySubstringQuery("  Red  Fox\nLine  ");
		expect(trigram).toEqual({
			kind: "accepted",
			query: {
				kind: "trigram",
				match: '"red  fox\nline"',
				text: "red  fox\nline",
			},
		});
	});

	it("accepts single emoji, BEL + char, and dotted capital I", () => {
		for (const [raw, expectedText] of [
			["\u0007a", "\u0007a"],
			["\u0007\u0007", "\u0007\u0007"],
			["😀", "😀"],
			["İ", "i\u0307"],
		] as const) {
			const classified = classifySubstringQuery(raw);
			expect(classified.kind, raw).toBe("accepted");
			if (classified.kind === "accepted") {
				expect(classified.query.kind).toBe("short");
				expect(classified.query.text).toBe(expectedText);
			}
		}
	});

	it("is idempotent at the 160 UTF-16 unit boundary and avoids lone surrogates", () => {
		const withSpace = `${"a".repeat(159)} bc`;
		const firstSpace = classifySubstringQuery(withSpace);
		expect(firstSpace.kind).toBe("accepted");
		if (firstSpace.kind === "accepted") {
			expect(firstSpace.query.text).toBe("a".repeat(159));
			expect(classifySubstringQuery(firstSpace.query.text)).toEqual(firstSpace);
		}

		const withEmoji = `${"a".repeat(159)}😀`;
		const firstEmoji = classifySubstringQuery(withEmoji);
		expect(firstEmoji.kind).toBe("accepted");
		if (firstEmoji.kind === "accepted") {
			expect(firstEmoji.query.text).toBe("a".repeat(159));
			expect(classifySubstringQuery(firstEmoji.query.text)).toEqual(firstEmoji);
		}
	});

	it("replaces unpaired surrogates identically to URLSearchParams without relying on toWellFormed", () => {
		const original = (String.prototype as { toWellFormed?: unknown }).toWellFormed;
		Object.defineProperty(String.prototype, "toWellFormed", {
			configurable: true,
			writable: true,
			value: undefined,
		});
		try {
			for (const raw of ["a\ud800", "a\udc00"]) {
				const fromJson = classifySubstringQuery(raw);
				const wireValue = new URLSearchParams(`q=${encodeURIComponent("a\ufffd")}`).get("q");
				const fromWire = classifySubstringQuery(wireValue);
				expect(fromJson).toEqual(fromWire);
				expect(fromJson.kind).toBe("accepted");
				if (fromJson.kind === "accepted") {
					expect(fromJson.query.text).toBe("a\ufffd");
				}
			}
		} finally {
			Object.defineProperty(String.prototype, "toWellFormed", {
				configurable: true,
				writable: true,
				value: original,
			});
		}
	});
});

describe("boundary helpers and SQL fragments", () => {
	it("enforces typed errors in requiredSubstringSearchQuery and requireAcceptedSubstringQuery", () => {
		expect(requiredSubstringSearchQuery(classifySubstringQuery(null))).toBeNull();
		expect(requiredSubstringSearchQuery(classifySubstringQuery("   "))).toBeNull();
		expect(() => requiredSubstringSearchQuery(classifySubstringQuery("a"))).toThrow(InputError);
		expect(() => requiredSubstringSearchQuery(classifySubstringQuery("a"))).toThrow("Search needs at least 2 characters.");
		expect(() => requiredSubstringSearchQuery(classifySubstringQuery("a\u0000b"))).toThrow("Search text cannot contain a NUL character.");
		expect(() => requireAcceptedSubstringQuery(classifySubstringQuery(null))).toThrow("Enter at least 2 characters to search.");
		expect(() => requireAcceptedSubstringQuery(classifySubstringQuery("  "))).toThrow("Enter at least 2 characters to search.");
		expect(() => requireAcceptedSubstringQuery(classifySubstringQuery("a"))).toThrow("Search needs at least 2 characters.");
	});

	it("builds candidate-driven FROM and instr residual fragments", () => {
		const trigram = requireAcceptedSubstringQuery(classifySubstringQuery("needle"));
		expect(substringCandidateFromSql("thread", trigram)).toContain("CROSS JOIN threads_index t ON t.rowid = m.rowid");
		expect(substringCandidateFromSql("comment", trigram)).toContain("CROSS JOIN comments_index c ON c.rowid = m.rowid");
		expect(substringResidualSql("t")).toBe("instr(t.search_text, ?) > 0");
		expect(substringResidualSql("c")).toBe("instr(c.search_text, ?) > 0");
	});

	it("measures UTF-8 byte length for LIKE patterns and orders strings by UTF-8 bytes", () => {
		expect(d1MaxLikePatternBytes).toBe(50);
		expect(escapeLike("a%_\\b")).toBe("a\\%\\_\\\\b");
		expect(utf8ByteLength(`%${"a".repeat(48)}%`)).toBe(50);
		expect(likePatternWithinD1Limit(`%${"a".repeat(48)}%`)).toBe(true);
		expect(likePatternWithinD1Limit(`%${"a".repeat(49)}%`)).toBe(false);
		expect(likePatternWithinD1Limit(`%${"界".repeat(16)}%`)).toBe(true);
		expect(likePatternWithinD1Limit(`%${"界".repeat(16)}a%`)).toBe(false);

		// U+E000 (EF 80 80) sorts before U+10000 (F0 90 80 80) in UTF-8 / SQLite BINARY,
		// unlike JavaScript UTF-16 order where \uE000 > \uD800\uDC00.
		expect(compareUtf8Bytes("\uE000", "\u{10000}")).toBeLessThan(0);
		expect(compareUtf8Bytes("bot_a", "bot_a0")).toBeLessThan(0);
		expect(compareUtf8Bytes("bot_a0", "bot_a1")).toBeLessThan(0);
	});

	it("keeps profile whitespace collapsing separate from post search", () => {
		expect(normalizeProfileSearchQuery("  Red   Fox  ")).toBe("red fox");
		expect(normalizeProfileSearchQuery("a*b")).toBe("a*b");
		expect(normalizeProfileSearchQuery("x")).toBeNull();
	});

	it("replaces NUL with space in substringIndexFields derived searchText and shortTokens (3.9.1)", () => {
		const fields = substringIndexFields("Red\u0000Fox\u0000\u0000Tail");
		expect(fields.searchText).toBe("red fox  tail");
		expect(fields.searchText).not.toContain("\u0000");
		expect(fields.searchText.includes("d f")).toBe(true);
		expect(fields.shortTokens).toContain("x6420"); // "d "
		expect(fields.shortTokens).toContain("x2066"); // " f"
		expect(fields.shortTokens).toContain("x6f78"); // "ox"
	});
});
