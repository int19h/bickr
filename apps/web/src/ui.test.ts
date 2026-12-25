import { describe, expect, it } from "vitest";
import { initials } from "./ui";

describe("initials", () => {
	it("keeps the existing initials for ordinary names", () => {
		expect(initials("ada")).toBe("AD");
		expect(initials("Ada Lovelace")).toBe("AL");
		expect(initials("北京")).toBe("北京");
		expect(initials(" ")).toBe("?");
	});

	it("keeps joined emoji, flags, skin tones, and combining marks whole", () => {
		expect(initials("👩‍👩‍👧‍👦")).toBe("👩‍👩‍👧‍👦");
		expect(initials("👩‍👩‍👧‍👦 Family 🇺🇳")).toBe("👩‍👩‍👧‍👦🇺🇳");
		expect(initials("👋🏽")).toBe("👋🏽");
		expect(initials("e\u0301")).toBe("E\u0301");
	});
});
