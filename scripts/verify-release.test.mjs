import { afterEach, describe, expect, it, vi } from "vitest";
import { PublicReleaseVerificationError, verifyPublicRelease } from "./verify-release.mjs";
import { sha256 } from "./release-support.mjs";

const commit = "a".repeat(40);
const localHtml = `<head><meta name="bickr-release" content="${commit}"></head><script src="/assets/index-hash.js"></script>`;
const oldHtml = localHtml.replace(commit, "b".repeat(40));
const checks = { build: { "assets/index-hash.js": sha256("bundle") } };
const plan = (environment = "test") => ({ commit, environment, origin: "https://example.com" });

function healthyResponse() {
	return Response.json({ ok: true });
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("custom domain release verification", () => {
	it.each(["test", "production"])("passes the first %s attempt without waiting and verifies the exact entry assets", async (environment) => {
		const request = vi.fn(async (url, options) => {
			if (environment === "test" && options.headers.cookie !== "bickr_test_environment=1") return new Response("Test gateway notice");
			if (url.endsWith("/api/runtime/health")) return healthyResponse();
			if (url.includes("/?release=")) return new Response(localHtml.replace("</head>", '<meta name="robots" content="noindex"></head>') + "<aside>Test notice</aside>");
			return new Response("bundle");
		});
		const wait = vi.fn();
		const result = await verifyPublicRelease(plan(environment), checks, localHtml, request, () => 0, wait);
		expect(result).toEqual({ attempts: 1, durationMs: 0 });
		expect(request).toHaveBeenCalledTimes(3);
		expect(wait).not.toHaveBeenCalled();
		if (environment === "production") expect(request.mock.calls.every(([, options]) => !options.headers.cookie)).toBe(true);
	});

	it("repeats the whole check when an old marker becomes the new marker", async () => {
		const request = vi.fn()
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(oldHtml))
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("bundle"));
		let time = 0;
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait);
		expect(result).toEqual({ attempts: 2, durationMs: 5_000 });
		expect(request).toHaveBeenCalledTimes(5);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("does not serve the checked release marker");
		expect(log.mock.calls[0][0]).toContain("waiting 5000 ms");
	});

	it("repeats the whole check when wrong asset bytes become right", async () => {
		const request = vi.fn()
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("stale bundle"))
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("bundle"));
		let time = 0;
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait);
		expect(result).toEqual({ attempts: 2, durationMs: 5_000 });
		expect(request).toHaveBeenCalledTimes(6);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
	});

	it("retries a network error and stops after one complete pass", async () => {
		const request = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed"))
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("bundle"));
		let time = 0;
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait);
		expect(result).toEqual({ attempts: 2, durationMs: 5_000 });
		expect(request).toHaveBeenCalledTimes(4);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
	});

	it("uses whole request timeouts with a fractional clock in the last 30 seconds", async () => {
		let time = 0.5;
		const request = vi.fn()
			.mockResolvedValueOnce(healthyResponse())
			.mockImplementationOnce(async () => { time = 95_000.25; return new Response(oldHtml); })
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("bundle"));
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait);
		expect(result).toEqual({ attempts: 2, durationMs: 100_000 });
		expect(Number.isInteger(result.durationMs)).toBe(true);
		expect(request).toHaveBeenCalledTimes(5);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 30_000, 20_000, 20_000, 20_000]);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("waiting 5000 ms");
	});

	it("keeps the last failure at the time limit and bounds requests by the remaining time", async () => {
		const firstFailure = new Error("first public failure");
		const lastFailure = new Error("last public failure");
		let time = 0.5;
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 114_000.25; throw firstFailure; })
			.mockImplementationOnce(async () => { time = 120_000.5; throw lastFailure; });
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(lastFailure);
		expect(error.message).toContain("last public failure");
		expect(error.message).toContain("2 attempts over 120.0 seconds");
		expect(error.verification).toEqual({ attempts: 2, durationMs: 120_000 });
		expect(request).toHaveBeenCalledTimes(2);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 1_000]);
		expect(log).toHaveBeenCalledTimes(2);
	});

	it("does not repeat a local build with no entry assets", async () => {
		const request = vi.fn();
		const now = vi.fn(() => 0);
		const wait = vi.fn();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, "<html></html>", request, now, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.message).toContain("The local build has no entry assets.");
		expect(error.verification).toEqual({ attempts: 0, durationMs: 0 });
		expect(request).not.toHaveBeenCalled();
		expect(now).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});
});
