import { describe, expect, it } from "vitest";
import { providerRequestErrorFromBody, providerStreamErrorFromChunk } from "../workers/agent-runtime/src/runtime/bot-runtime";
import { agentLogFailure } from "../workers/agent-runtime/src/runtime/agent-log-store";
import { readProviderErrorBody } from "../workers/agent-runtime/src/provider/sse";
import { ProviderRoutingRetry, providerRetryKey } from "../workers/agent-runtime/src/provider/retry";
import allowed from "./fixtures/openrouter-routing/allowed.json";
import ignored from "./fixtures/openrouter-routing/ignored-single.json";
import toolCompatibility from "./fixtures/openrouter-routing/tool-compatibility.json";

async function httpError(status: number, body: unknown) {
	const read = await readProviderErrorBody(Response.json(body, { status }), new AbortController().signal);
	return providerRequestErrorFromBody(status, "requested-model", "endpoint", read);
}

describe("provider error boundary", () => {
	it("keeps a body-read diagnostic separate from provider output", async () => {
		const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("Unreadable")); } });
		const body = await readProviderErrorBody(new Response(stream, { status: 502 }), new AbortController().signal);
		const error = providerRequestErrorFromBody(502, "requested-model", "endpoint", body);
		expect(error.body).toBe("Failed to read the provider error response.");
		expect(error.retryBody).toBe(error.body);
		expect(error.rawResponse).toBe("");
	});

	it("parses routing metadata past the display limit", async () => {
		const error = await httpError(404, { diagnostics: "界".repeat(1_000), ...allowed });
		expect(error.body.endsWith("...")).toBe(true);
		expect(new TextEncoder().encode(error.body).length).toBeLessThanOrEqual(1_203);
		expect(error.providerError).toMatchObject({
			routingStep: { kind: "allowed_providers", value: "Filter by Allowed Providers" },
			requestedProviders: ["google-ai-studio/flex", "google-vertex/global/flex"],
			availableProviders: ["meta"],
		});
		expect(providerRetryKey(error)).toBeNull();
	});

	it("bounds parsing of oversized HTTP bodies", async () => {
		const error = await httpError(404, { diagnostics: "界".repeat(6_000), ...allowed });
		expect(error.providerError).toBeUndefined();
		expect(new TextEncoder().encode(error.body).length).toBeLessThanOrEqual(1_203);
	});

	it("recognizes the tool-compatibility routing step without using provider prose", async () => {
		const error = await httpError(404, toolCompatibility);
		expect(error.providerError?.routingStep).toEqual({
			kind: "tool_compatibility",
			value: "Filter by Tool Compatibility",
		});
		expect(providerRetryKey(error)).toBeNull();
	});

	it("keeps an unknown step verbatim and does not infer steps from the message", async () => {
		const value = " Filter by New Providers ";
		const error = await httpError(502, {
			error: { ...ignored.error, metadata: { failed_routing_step: value } },
		});
		expect(error.providerError?.routingStep).toEqual({ kind: "unknown", value });
		expect(providerRetryKey(error)).toBeNull();
		const noStep = await httpError(404, { error: { message: ignored.error.message } });
		expect(noStep.providerError?.routingStep).toBeUndefined();
	});

	it("uses stable typed 429 fields in both HTTP and stream errors", async () => {
		const errorBody = (generationTime: number) => ({
			error: {
				code: 429,
				message: "Provider returned error",
				metadata: {
					provider_name: "Baidu",
					provider_error_code: "tpm_rate_limit_exceeded",
					generation_time: generationTime,
				},
			},
		});
		const first = errorBody(191);
		const second = errorBody(361);
		const http = await httpError(429, first);
		expect(http.providerError?.providerErrorCode).toBe("tpm_rate_limit_exceeded");
		expect(providerRetryKey(http)).toBe(providerRetryKey(await httpError(429, second)));
		const streamKey = providerRetryKey(providerStreamErrorFromChunk(first));
		expect(streamKey).toBe(providerRetryKey(providerStreamErrorFromChunk(second)));
		expect(streamKey).not.toBe(providerRetryKey(http));
	});

	it("uses the body for message-only HTTP and stream errors, even with a numeric code", async () => {
		const first = { error: { message: "Internal Server Error" } };
		const second = { error: { message: "Provider returned error", code: 500 } };
		expect(providerRetryKey(await httpError(500, first))).not.toBe(providerRetryKey(await httpError(500, second)));
		expect(providerRetryKey(providerStreamErrorFromChunk({ error: { ...first.error, code: 500 } })))
			.not.toBe(providerRetryKey(providerStreamErrorFromChunk(second)));
	});

	it.each([
		{ status: 429, native: [{ type: "tokens", code: "rate_limit_exceeded" }, { type: "tokens", code: "rate_limit_exceeded" }], retries: [true, false] },
		{ status: 503, native: [{ code: "unavailable" }, { code: "overloaded" }], metadata: { provider_name: "Example" }, retries: [true, true] },
	])("preserves ordinary HTTP $status retries and streamed diagnostics for native fields", async ({ status, native, metadata, retries }) => {
		const routing = new ProviderRoutingRetry(undefined);
		let previousRetryKey: string | null = null;
		const actual = [];
		for (const [index, fields] of native.entries()) {
			const message = `Try again in ${8 - index} seconds.`;
			const body = { error: { ...fields, message, metadata } };
			const http = await httpError(status, body);
			const retry = routing.retry(http, index + 1, previousRetryKey);
			previousRetryKey = retry?.previousRetryKey ?? null;
			actual.push(Boolean(retry));
			const stream = providerStreamErrorFromChunk(body)!;
			expect(stream.body).toBe(message);
			expect(stream.providerError?.errorType).toBeUndefined();
			expect(agentLogFailure(stream)).toEqual(agentLogFailure(providerStreamErrorFromChunk({ error: { message, metadata } })));
		}
		expect(actual).toEqual(retries);
	});

	it("distinguishes unstructured failures past the display excerpt", async () => {
		const prefix = "x".repeat(2_000);
		const first = await httpError(500, { error: { message: `${prefix}A` } });
		const second = await httpError(500, { error: { message: `${prefix}B` } });
		expect(first.body).toBe(second.body);
		expect(providerRetryKey(first)).not.toBe(providerRetryKey(second));
	});

	it("reads the same routing fields from a streamed error", () => {
		const error = providerStreamErrorFromChunk({ model: "response-model", ...allowed });
		expect(error?.responseModel).toBe("response-model");
		expect(error?.providerError?.routingStep?.kind).toBe("allowed_providers");
		expect(providerRetryKey(error)).toBeNull();
	});
});
