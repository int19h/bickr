import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderRequestError, ProviderRequestTimeoutError } from "../workers/agent-runtime/src/errors";
import {
	ProviderRoutingRetry,
	providerRetryDelayMsForAttempt,
	providerRetryKey,
} from "../workers/agent-runtime/src/provider/retry";

describe("provider retry policy", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("requires consecutive retries to have the same key", () => {
		const firstError = new ProviderRequestError(502, "model", "endpoint", "first failure");
		const repeatedError = new ProviderRequestError(502, "model", "endpoint", "first failure");
		const differentError = new ProviderRequestError(503, "model", "endpoint", "second failure");
		const policy = new ProviderRoutingRetry(undefined);
		const firstKey = policy.retry(firstError, 1, null)!.previousRetryKey;

		expect(JSON.parse(firstKey!)).toEqual(["provider_body", { transportStatus: 502, providerStatus: 502, body: "first failure" }]);
		expect(policy.retry(repeatedError, 2, firstKey)?.previousRetryKey).toBe(firstKey);
		expect(policy.retry(differentError, 2, firstKey)).toBeUndefined();
	});

	it("classifies retryable request and timeout errors", () => {
		expect(providerRetryKey(new ProviderRequestError(429, "model", "endpoint", "limited"))).not.toBeNull();
		expect(providerRetryKey(new ProviderRequestTimeoutError(60_000))).toBe('["provider_request_timeout",60000]');
		expect(providerRetryKey(new ProviderRequestError(400, "model", "endpoint", "invalid"))).toBeNull();
	});

	it("grows exponential backoff by a factor of three", () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);

		expect(providerRetryDelayMsForAttempt(2)).toBe(3_000);
		expect(providerRetryDelayMsForAttempt(3)).toBe(9_000);
		expect(providerRetryDelayMsForAttempt(4)).toBe(27_000);
	});

	it("keeps retry jitter within one third of the base delay", () => {
		const random = vi.spyOn(Math, "random");
		random.mockReturnValueOnce(0).mockReturnValueOnce(1);

		expect(providerRetryDelayMsForAttempt(2)).toBe(2_000);
		expect(providerRetryDelayMsForAttempt(2)).toBe(4_000);
	});

	it.each([[502, 429], [429, 502]])("ignores a named provider for transport %i and provider status %i", (status, providerStatus) => {
		const error = new ProviderRequestError(status, "model", "endpoint", "upstream limited", {
			providerError: { kind: "provider_error", status: providerStatus, providerName: "DeepInfra" },
		});
		const settings = { providerRouting: { order: ["openrouter/fallback"], ignore: ["A"] } };
		const policy = new ProviderRoutingRetry(settings.providerRouting);
		expect(policy.retry(error, 1, null)).toEqual({
			previousRetryKey: null,
			delayMs: 0,
			reason: `${status}:upstream limited; ignoring upstream provider DeepInfra`,
		});
		expect(policy.settings(settings).providerRouting).toEqual({
			order: ["openrouter/fallback"], ignore: ["A", "DeepInfra"],
		});
		expect(policy.retry(error, 2, null)).toBeUndefined();
		const ownerIgnored = new ProviderRoutingRetry({ ignore: [" DEEPINFRA "] });
		expect(ownerIgnored.retry(error, 1, null)).toBeUndefined();
	});
});
