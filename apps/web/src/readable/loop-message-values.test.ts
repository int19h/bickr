import { describe, expect, it } from "vitest";
import { trimReadableSnippet } from "./loop-message-values";

describe("trimReadableSnippet", () => {
	it("does not split a grapheme at the snippet boundary", () => {
		const family = "👩‍👩‍👧‍👦";
		expect(trimReadableSnippet(`${"x".repeat(236)}${family}tail`)).toBe(`${"x".repeat(236)}${family}...`);
	});
});
