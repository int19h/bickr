import { afterEach, describe, expect, it, vi } from "vitest";
import { BodyReadTimeoutError, BodySizeLimitError } from "./bounded-body";
import {
	completeOpenRouterModelId,
	createOpenRouterModelToolSupportLookup,
	OpenRouterModelEndpointError,
} from "./openrouter-model-tool-support";
import type { fetchProviderResponse } from "./provider-transport";

afterEach(() => vi.useRealTimers());

function endpoints(parameters: readonly string[] = []) {
	return { data: { endpoints: [{ tag: "provider", supported_parameters: parameters }] } };
}

describe("OpenRouter model tool support", () => {
	it("returns supported, unsupported, and unknown from structured endpoint data", async () => {
		const fetcher = vi.fn<typeof fetchProviderResponse>(async (input) => {
			const model = decodeURIComponent(String(input).split("/models/")[1]!).split("/endpoints")[0]!;
			if (model === "example/empty") return Response.json({ data: { endpoints: [] } });
			return Response.json(endpoints(model === "example/tools" ? ["tools"] : []));
		});
		const load = createOpenRouterModelToolSupportLookup(fetcher);
		expect(await load("example/tools")).toEqual({ kind: "supported" });
		expect(await load("example/no-tools")).toEqual({ kind: "unsupported" });
		expect(await load("example/empty")).toEqual({ kind: "unknown" });
		expect(completeOpenRouterModelId(" Example/Tools ")).toBe("example/tools");
		expect(await load("incomplete")).toEqual({ kind: "unknown" });
	});

	it("lets measured tool calls override the catalog but not an empty endpoint list", async () => {
		const fetcher = vi.fn<typeof fetchProviderResponse>(async () => Response.json(endpoints()));
		const load = createOpenRouterModelToolSupportLookup(fetcher);
		expect(await load("ricursiveai/ripple-65b-preview")).toEqual({ kind: "supported" });
		expect(await load("nvidia/switchyard")).toEqual({ kind: "supported" });
		const empty = createOpenRouterModelToolSupportLookup(async () => Response.json({ data: { endpoints: [] } }));
		expect(await empty("nvidia/switchyard")).toEqual({ kind: "unknown" });
	});

	it.each(["nitro", "floor"])("uses the base model's measured tool calls for the :%s provider sort shortcut", async (shortcut) => {
		const fetcher = vi.fn<typeof fetchProviderResponse>(async () => Response.json(endpoints()));
		const load = createOpenRouterModelToolSupportLookup(fetcher);
		expect(await load(`ricursiveai/ripple-65b-preview:${shortcut}`)).toEqual({ kind: "supported" });
		expect(String(fetcher.mock.calls[0]?.[0])).toContain(`ripple-65b-preview%3A${shortcut}/endpoints`);
	});

	it("keeps :free as a distinct variant rather than borrowing base-model measurements", async () => {
		const load = createOpenRouterModelToolSupportLookup(async () => Response.json(endpoints()));
		expect(await load("ricursiveai/ripple-65b-preview:free")).toEqual({ kind: "unsupported" });
	});

	it("caches completed answers for five minutes and retries failures", async () => {
		let now = 0;
		const fetcher = vi.fn<typeof fetchProviderResponse>()
			.mockResolvedValueOnce(Response.json({}, { status: 503 }))
			.mockImplementation(async () => Response.json(endpoints(["tools"])));
		const load = createOpenRouterModelToolSupportLookup(fetcher, () => now);
		await expect(load("example/model")).rejects.toBeInstanceOf(OpenRouterModelEndpointError);
		for (let index = 0; index < 100; index++) expect(await load("EXAMPLE/MODEL")).toEqual({ kind: "supported" });
		expect(fetcher).toHaveBeenCalledTimes(2);
		now = 300_000;
		await load("example/model");
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("bounds the response body and headers deadline", async () => {
		const oversized = createOpenRouterModelToolSupportLookup(async () =>
			new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2_000_001)); } }))
		);
		await expect(oversized("example/model")).rejects.toBeInstanceOf(BodySizeLimitError);

		vi.useFakeTimers();
		const stalled = createOpenRouterModelToolSupportLookup(() => new Promise(() => {}));
		const assertion = expect(stalled("example/model")).rejects.toBeInstanceOf(BodyReadTimeoutError);
		await vi.advanceTimersByTimeAsync(10_001);
		await assertion;
	});
});
