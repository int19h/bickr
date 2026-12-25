import { describe, expect, it } from "vitest";
import { trimReadableSnippet } from "./loop-message-values";

describe("trimReadableSnippet", () => {
	it("does not split a grapheme at the snippet boundary", () => {
		const family = "👩‍👩‍👧‍👦";
		expect(trimReadableSnippet(`${"x".repeat(236)}${family}tail`)).toBe(`${"x".repeat(236)}...`);
	});

	it("keeps the snippet within its code-unit limit when emoji are dense", () => {
		expect(trimReadableSnippet(`${"😀".repeat(120)}x`)).toBe(`${"😀".repeat(118)}...`);
	});
});
