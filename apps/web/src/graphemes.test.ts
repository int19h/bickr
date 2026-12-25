import { describe, expect, it } from "vitest";
import { firstGraphemes, graphemePrefixWithinCodeUnits } from "./graphemes";

describe("grapheme helpers", () => {
	it("keeps the code-unit bound when many emoji fill the input", () => {
		const input = `${"😀".repeat(120)}x`;
		expect(input.length).toBe(241);
		expect(graphemePrefixWithinCodeUnits(input, 237)).toBe("😀".repeat(118));
		expect(graphemePrefixWithinCodeUnits(input, 237).length).toBe(236);
	});

	it("still counts graphemes for initials and glyphs", () => {
		expect(firstGraphemes("👩‍👩‍👧‍👦abc", 1)).toBe("👩‍👩‍👧‍👦");
		expect(firstGraphemes("abc", 2)).toBe("ab");
	});
});
