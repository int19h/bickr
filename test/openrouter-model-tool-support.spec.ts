import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onRequestGet as toolSupportRoute } from "../apps/web/functions/api/openrouter/tool-support";
import { loadOpenRouterModelToolSupport } from "@bickr/shared/openrouter-model-tool-support";
import { authCookie, contextFor } from "./helpers/index-harness";

beforeEach(() => loadOpenRouterModelToolSupport.clear());
afterEach(() => {
	loadOpenRouterModelToolSupport.clear();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function call(model: string, cookie?: string) {
	const actualCookie = cookie ?? await authCookie();
	return toolSupportRoute(contextFor<typeof toolSupportRoute>(
		new Request(`https://bickr.social/api/openrouter/tool-support?model=${encodeURIComponent(model)}`, {
			headers: actualCookie ? { cookie: actualCookie } : {},
		}),
	));
}

async function support(response: Response) {
	const body = await response.json() as { data: { support: { kind: string } } };
	return body.data.support;
}

describe("OpenRouter tool-support route", () => {
	it("requires a signed-in complete user", async () => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		expect((await call("example/model", "")).status).toBe(401);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("answers supported when an endpoint advertises tools", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({
			data: { endpoints: [{ tag: "provider", supported_parameters: ["tools"] }] },
		})));
		const response = await call("example/tools");
		expect(response.status).toBe(200);
		expect(await support(response)).toEqual({ kind: "supported" });
		expect(response.headers.get("cache-control")).toBe("private, max-age=300");
	});

	it("answers unsupported when no endpoint advertises tools and no probe succeeded", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({
			data: { endpoints: [{ tag: "provider", supported_parameters: ["reasoning"] }] },
		})));
		expect(await support(await call("example/not-in-capability-table"))).toEqual({ kind: "unsupported" });
	});

	it("answers unknown for an empty endpoint list", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { endpoints: [] } })));
		expect(await support(await call("example/empty"))).toEqual({ kind: "unknown" });
	});

	it("lets measured table evidence override a catalog without tools", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({
			data: { endpoints: [{ tag: "primeintellect/bf16", supported_parameters: [] }] },
		})));
		expect(await support(await call("ricursiveai/ripple-65b-preview"))).toEqual({ kind: "supported" });
	});

	it.each([
		`example/${"x".repeat(512)}`,
		"../..",
		"./model",
		"example/..",
	])("answers unknown without fetching for an invalid model parameter %s", async (model) => {
		const fetcher = vi.fn();
		vi.stubGlobal("fetch", fetcher);
		expect(await support(await call(model))).toEqual({ kind: "unknown" });
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("answers unknown without caching a failed lookup", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 503 })));
		const response = await call("example/unavailable");
		expect(response.status).toBe(200);
		expect(await support(response)).toEqual({ kind: "unknown" });
		expect(response.headers.get("cache-control")).toBe("no-store");
	});
});
