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

function expectRequestSignals(request, timeout) {
	expect(request.mock.calls).toHaveLength(timeout.mock.calls.length);
	for (const [index, [, options]] of request.mock.calls.entries()) {
		expect(options.signal).toBeInstanceOf(AbortSignal);
		expect(options.signal).toBe(timeout.mock.results[index].value);
	}
}

function rejectOnAbort(signal, onAbort) {
	return new Promise((_, reject) => {
		const abort = () => { onAbort(); reject(signal.reason); };
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	});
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

	it("accepts a complete pass that ends shortly after the time limit", async () => {
		let time = 0;
		const request = vi.fn(async (url) => {
			if (url.endsWith("/api/runtime/health")) return healthyResponse();
			if (url.includes("/?release=")) return new Response(localHtml);
			time = 120_002;
			return new Response("bundle");
		});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, vi.fn());
		expect(result).toEqual({ attempts: 1, durationMs: 120_002 });
	});

	it("formats every failure message", async () => {
		const entryPath = `/?release=${commit}`;
		const assetPath = "/assets/index-hash.js";
		const networkError = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
		const forms = [
			{ response: new Response(null, { status: 503 }), expected: "Attempt 1 failed: runtime health check returned HTTP 503 (/api/runtime/health). Next attempt in 5 seconds." },
			{ response: Response.json({ ok: false }), expected: "Attempt 1 failed: runtime health check did not report ok (/api/runtime/health). Next attempt in 5 seconds." },
			{ response: healthyResponse(), expected: `Attempt 1 failed: entry page returned HTTP 503 (${entryPath}). Next attempt in 5 seconds.`, second: new Response(null, { status: 503 }) },
			{ response: healthyResponse(), expected: `Attempt 1 failed: entry page does not have the checked release marker (${entryPath}). Next attempt in 5 seconds.`, second: new Response(oldHtml) },
			{ response: healthyResponse(), expected: `Attempt 1 failed: entry page does not list the same entry assets as the checked build (${entryPath}). Next attempt in 5 seconds.`, second: new Response(`<head><meta name="bickr-release" content="${commit}"></head>`) },
			{ response: healthyResponse(), expected: `Attempt 1 failed: entry asset returned HTTP 404 (${assetPath}). Next attempt in 5 seconds.`, second: new Response(localHtml), third: new Response(null, { status: 404 }) },
			{ response: healthyResponse(), expected: `Attempt 1 failed: entry asset has different bytes than the checked build (${assetPath}). Next attempt in 5 seconds.`, second: new Response(localHtml), third: new Response("stale bundle") },
			{ error: networkError, expected: "Attempt 1 failed: fetch failed, ECONNREFUSED (/api/runtime/health). Next attempt in 5 seconds." },
			{ terminal: true, expectedLast: "Attempt 23 failed: runtime health check returned HTTP 503 (/api/runtime/health). No time is left for another attempt.", expectedFinal: "Public release check failed after 23 attempts in 119.9 seconds: runtime health check returned HTTP 503 (/api/runtime/health)." },
			{ localHtml: "<html></html>", expectedFinal: "Public release check did not start: the local build has no entry assets." },
			{ localHtml: oldHtml, expectedFinal: "Public release check did not start: the local build has no release marker for the checked commit." },
			{ checks: { build: {} }, expectedFinal: `Public release check did not start: the check record has no hash for local entry asset ${assetPath}.` },
		];
		for (const form of forms) {
			let time = 0;
			let calls = 0;
			const request = vi.fn(async (url) => {
				calls++;
				if (form.terminal) {
					if (calls === 23) time = 119_900;
					return new Response(null, { status: 503 });
				}
				if (calls === 1 && form.error) throw form.error;
				const first = [form.response, form.second, form.third][calls - 1];
				if (first) return first;
				if (url.endsWith("/api/runtime/health")) return healthyResponse();
				if (url.includes("/?release=")) return new Response(localHtml);
				return new Response("bundle");
			});
			const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			const result = await verifyPublicRelease(plan(), form.checks ?? checks, form.localHtml ?? localHtml, request, () => time, wait).catch((error) => error);
			if (form.expected) {
				expect(result).toEqual({ attempts: 2, durationMs: 5_000 });
				expect(log.mock.calls[0][0]).toBe(form.expected);
			}
			if (form.expectedLast) expect(log.mock.calls[22][0]).toBe(form.expectedLast);
			if (form.expectedFinal) expect(result.message).toBe(form.expectedFinal);
			log.mockRestore();
		}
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
		expect(log.mock.calls[0][0]).toContain("entry page does not have the checked release marker");
		expect(log.mock.calls[0][0]).toContain("Next attempt in 5 seconds.");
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

	it("logs a wrapped network error and stops after one complete pass", async () => {
		const networkError = new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
		const request = vi.fn().mockRejectedValueOnce(networkError)
			.mockResolvedValueOnce(healthyResponse()).mockResolvedValueOnce(new Response(localHtml)).mockResolvedValueOnce(new Response("bundle"));
		let time = 0;
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait);
		expect(result).toEqual({ attempts: 2, durationMs: 5_000 });
		expect(request).toHaveBeenCalledTimes(4);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(log.mock.calls[0][0]).toContain("/api/runtime/health");
		expect(log.mock.calls[0][0]).toContain("ECONNREFUSED");
		expect(log.mock.calls[0][0]).not.toContain("\n");
	});

	it("keeps request diagnostics when a network error is followed by a different failure", async () => {
		const networkError = new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) });
		const lastFailure = new Error("entry request failed", { cause: { code: "ECONNRESET" } });
		let time = 0;
		const request = vi.fn().mockRejectedValueOnce(networkError).mockResolvedValueOnce(healthyResponse())
			.mockImplementationOnce(async () => { time = 120_000; throw lastFailure; });
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(lastFailure);
		expect(error.message).toContain(`/?release=${commit}`);
		expect(error.message).toContain("ECONNRESET");
		expect(error.message).not.toContain("\n");
		expect(log.mock.calls[0][0]).toContain("/api/runtime/health");
		expect(log.mock.calls[0][0]).toContain("ECONNREFUSED");
		expect(log.mock.calls[1][0]).toContain(`/?release=${commit}`);
		expect(log.mock.calls[1][0]).toContain("ECONNRESET");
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
		expectRequestSignals(request, timeout);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("Next attempt in 5 seconds.");
	});

	it("keeps the earlier failure when the remaining-time signal cuts off the last attempt", async () => {
		const firstFailure = new Error("specific public failure");
		let time = 0.5;
		const controller = new AbortController();
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 113_000.25; throw firstFailure; })
			.mockImplementationOnce(async (_url, options) => {
				queueMicrotask(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")));
				return rejectOnAbort(options.signal, () => { time = 120_000.5; });
			});
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(firstFailure);
		expect(error.message).toContain("specific public failure");
		expect(error.message).toContain("2 attempts in 120.0 seconds");
		expect(error.verification).toEqual({ attempts: 2, durationMs: 120_000 });
		expect(request).toHaveBeenCalledTimes(2);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 2_000]);
		expectRequestSignals(request, timeout);
	});

	it("keeps the earlier failure when the signal fires just before the clock reaches the limit", async () => {
		const firstFailure = new Error("specific public failure");
		let time = 0.5;
		const controller = new AbortController();
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 113_000.25; throw firstFailure; })
			.mockImplementationOnce(async (_url, options) => {
				queueMicrotask(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")));
				return rejectOnAbort(options.signal, () => { time = 119_990.5; });
			});
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(firstFailure);
		expect(error.message).toContain("/api/runtime/health");
		expect(error.verification).toEqual({ attempts: 2, durationMs: 119_990 });
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[1][0]).toContain("No time is left for another attempt");
		expect(log.mock.calls[1][0]).not.toContain("before the next attempt");
		expectRequestSignals(request, timeout);
	});

	it("treats a normal request limit equal to the remaining time as a cut-off", async () => {
		const firstFailure = new Error("specific public failure");
		let time = 0;
		const controller = new AbortController();
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 75_000; throw firstFailure; })
			.mockImplementationOnce(async (_url, options) => {
				queueMicrotask(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")));
				return rejectOnAbort(options.signal, () => { time = 120_000.5; });
			});
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(firstFailure);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 40_000]);
		expectRequestSignals(request, timeout);
	});

	it("reports the cut-off itself when no earlier failure exists", async () => {
		let time = 0.5;
		let clockReads = 0;
		const controller = new AbortController();
		const now = vi.fn(() => {
			clockReads++;
			if (clockReads === 2) time = 119_000.25;
			return time;
		});
		const request = vi.fn(async (_url, options) => {
			queueMicrotask(() => controller.abort(new DOMException("Deadline expired", "TimeoutError")));
			return rejectOnAbort(options.signal, () => { time = 120_000.5; });
		});
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, now, vi.fn()).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause?.name).toBe("TimeoutError");
		expect(error.verification).toEqual({ attempts: 1, durationMs: 120_000 });
		expectRequestSignals(request, timeout);
	});

	it("keeps a timeout that used the request's full normal limit", async () => {
		const firstFailure = new Error("earlier public failure");
		let time = 0;
		const controller = new AbortController();
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 1_000; throw firstFailure; })
			.mockImplementationOnce(async (_url, options) => {
				queueMicrotask(() => controller.abort(new DOMException("Request timed out", "TimeoutError")));
				return rejectOnAbort(options.signal, () => { time = 120_000.5; });
			});
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause?.name).toBe("TimeoutError");
		expect(error.cause).not.toBe(firstFailure);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 40_000]);
		expectRequestSignals(request, timeout);
	});

	it("keeps the last failure at the time limit and bounds requests by the remaining time", async () => {
		const firstFailure = new Error("first public failure");
		const lastFailure = new Error("last public failure");
		let time = 0.5;
		const request = vi.fn()
			.mockImplementationOnce(async () => { time = 113_000.25; throw firstFailure; })
			.mockImplementationOnce(async () => { time = 120_000.5; throw lastFailure; });
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(lastFailure);
		expect(error.message).toContain("last public failure");
		expect(error.message).toContain("2 attempts in 120.0 seconds");
		expect(error.verification).toEqual({ attempts: 2, durationMs: 120_000 });
		expect(request).toHaveBeenCalledTimes(2);
		expect(wait).toHaveBeenCalledExactlyOnceWith(5_000);
		expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([40_000, 2_000]);
		expectRequestSignals(request, timeout);
		expect(log).toHaveBeenCalledTimes(2);
	});

	it("does not start another attempt when five seconds plus one second remains", async () => {
		const failure = new Error("public failure");
		let time = 0;
		let calls = 0;
		const request = vi.fn(async () => {
			calls++;
			if (calls === 1) { time = 114_998.5; throw failure; }
			time = 120_003.5;
			throw new Error("unexpected later failure");
		});
		const wait = vi.fn(async () => { time = 120_003.5; });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((caught) => caught);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(failure);
		expect(error.verification).toEqual({ attempts: 1, durationMs: 114_999 });
		expect(request).toHaveBeenCalledTimes(1);
		expect(wait).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("No time is left for another attempt");
	});

	it("fails at once when another attempt does not fit in the time limit", async () => {
		const failure = new Error("public failure");
		let time = 0;
		const request = vi.fn(async () => { time = 115_000; throw failure; });
		const wait = vi.fn(async (milliseconds) => { time += milliseconds; });
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, localHtml, request, () => time, wait).catch((caught) => caught);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.cause).toBe(failure);
		expect(error.verification).toEqual({ attempts: 1, durationMs: 115_000 });
		expect(request).toHaveBeenCalledTimes(1);
		expect(wait).not.toHaveBeenCalled();
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).toContain("No time is left for another attempt");
		expect(log.mock.calls[0][0]).not.toContain("before the next attempt");
	});

	it("does not repeat a local build with no release marker for the commit", async () => {
		let time = 0;
		const request = vi.fn(async (url) => {
			if (url.endsWith("/api/runtime/health")) return healthyResponse();
			time = 120_000;
			return new Response(oldHtml);
		});
		const now = vi.fn(() => time);
		const wait = vi.fn();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, oldHtml, request, now, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.message).toBe("Public release check did not start: the local build has no release marker for the checked commit.");
		expect(error.verification).toEqual({ attempts: 0, durationMs: 0 });
		expect(request).not.toHaveBeenCalled();
		expect(now).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});

	it("does not repeat an entry asset with no hash in the check record", async () => {
		let time = 0;
		const request = vi.fn(async (url) => {
			if (url.endsWith("/api/runtime/health")) return healthyResponse();
			if (url.includes("/?release=")) return new Response(localHtml);
			time = 120_000;
			return new Response("bundle");
		});
		const now = vi.fn(() => time);
		const wait = vi.fn();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), { build: {} }, localHtml, request, now, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.message).toBe("Public release check did not start: the check record has no hash for local entry asset /assets/index-hash.js.");
		expect(error.verification).toEqual({ attempts: 0, durationMs: 0 });
		expect(request).not.toHaveBeenCalled();
		expect(now).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});

	it("does not repeat a local build with no entry assets", async () => {
		const request = vi.fn();
		const now = vi.fn(() => 0);
		const wait = vi.fn();
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const error = await verifyPublicRelease(plan(), checks, "<html></html>", request, now, wait).catch((failure) => failure);
		expect(error).toBeInstanceOf(PublicReleaseVerificationError);
		expect(error.message).toBe("Public release check did not start: the local build has no entry assets.");
		expect(error.verification).toEqual({ attempts: 0, durationMs: 0 });
		expect(request).not.toHaveBeenCalled();
		expect(now).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		expect(log).not.toHaveBeenCalled();
	});
});
