import { expect, it } from "vitest";

it("runs in workerd with the December 1, 2026 compatibility defaults", () => {
	// The pool can fall back to an older date when its workerd lags Wrangler.
	expect(globalThis).toHaveProperty("Temporal.PlainDate.from", expect.any(Function));
});
