import { performance } from "node:perf_hooks";
import { sha256 } from "./release-support.mjs";

const verificationTimeoutMs = 120_000;
const retryDelayMs = 5_000;
const defaultWait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function entryAssets(html) {
	return [...new Set(Array.from(html.matchAll(/(?:src|href)\s*=\s*["'](\/assets\/[^"'?#]+)["']/g), (match) => match[1]))];
}

function hasReleaseMarker(html, commit) {
	const markers = html.match(/<meta\b[^>]*>/gi) ?? [];
	const content = new RegExp(`\\bcontent=["']${commit}["']`);
	return markers.some((tag) => /\bname=["']bickr-release["']/.test(tag) && content.test(tag));
}

function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

export class PublicReleaseVerificationError extends Error {
	constructor(failure, attempts, durationMs) {
		super(`${errorMessage(failure)} Public release verification failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"} over ${(durationMs / 1000).toFixed(1)} seconds.`, { cause: failure });
		this.name = "PublicReleaseVerificationError";
		this.verification = { attempts, durationMs };
	}
}

async function checkPublicRelease(plan, checks, paths, remainingTime, request, requestState) {
	// Test's migration gateway requires the same explicit opt-in as a browser.
	// Send it on the entry and asset requests. It grants no account identity.
	const headers = plan.environment === "test" ? { cookie: "bickr_test_environment=1" } : {};
	const get = (path, timeout) => {
		const remaining = Math.max(0, remainingTime());
		const requestTimeout = Math.min(timeout, remaining);
		requestState.deadlineLimited = remaining <= timeout;
		requestState.signal = AbortSignal.timeout(requestTimeout);
		return request(`${plan.origin}${path}`, {
			headers, cache: "no-store", signal: requestState.signal,
		});
	};
	const health = await get("/api/runtime/health", 40_000);
	if (!health.ok || (await health.json()).ok !== true) throw new Error("The custom domain runtime health check failed.");
	const index = await get(`/?release=${plan.commit}`, 30_000);
	if (!index.ok) throw new Error("The custom domain entry page failed.");
	const html = await index.text();
	// Pages rewrites titles, metadata, and the test notice. A source marker and
	// immutable entry asset hashes survive those expected HTML transformations.
	if (!hasReleaseMarker(html, plan.commit)) throw new Error("The custom domain does not serve the checked release marker.");
	const published = new Set(entryAssets(html));
	if (paths.some((path) => !published.has(path))) throw new Error("The custom domain entry assets differ from the checked build.");
	for (const path of paths) {
		const asset = await get(path, 30_000);
		if (!asset.ok || sha256(Buffer.from(await asset.arrayBuffer())) !== checks.build[path.slice(1)]) {
			throw new Error(`The custom domain asset does not match: ${path}`);
		}
	}
}

export async function verifyPublicRelease(plan, checks, localHtml, request = fetch, now = () => performance.now(), wait = defaultWait) {
	// Local build and check-record faults cannot become valid while public content propagates.
	const paths = entryAssets(localHtml);
	if (!paths.length) throw new PublicReleaseVerificationError(new Error("The local build has no entry assets."), 0, 0);
	if (!hasReleaseMarker(localHtml, plan.commit)) {
		throw new PublicReleaseVerificationError(new Error("The local build has no release marker for the checked commit."), 0, 0);
	}
	for (const path of paths) {
		if (typeof checks.build[path.slice(1)] !== "string") {
			throw new PublicReleaseVerificationError(new Error(`The check record has no hash for local entry asset ${path}.`), 0, 0);
		}
	}
	const startedAt = now();
	// Rounding elapsed time up rounds request time left down, so a timer cannot outlive the deadline.
	const elapsedTime = () => Math.max(0, Math.ceil(now() - startedAt));
	let attempts = 0;
	let lastFailure;
	for (;;) {
		const elapsed = elapsedTime();
		if (elapsed >= verificationTimeoutMs) {
			throw new PublicReleaseVerificationError(lastFailure ?? new Error("The public release verification time limit expired."), attempts, elapsed);
		}
		attempts++;
		const requestState = { deadlineLimited: false };
		try {
			await checkPublicRelease(plan, checks, paths, () => Math.max(0, verificationTimeoutMs - elapsedTime()), request, requestState);
			return { attempts, durationMs: elapsedTime() };
		} catch (error) {
			const earlierFailure = lastFailure;
			const cutOff = requestState.deadlineLimited && error === requestState.signal?.reason && error?.name === "TimeoutError";
			lastFailure = cutOff && earlierFailure ? earlierFailure : error;
			const durationMs = elapsedTime();
			const remainingMs = verificationTimeoutMs - durationMs;
			if (remainingMs <= 0) {
				console.error(`Public release verification attempt ${attempts} failed: ${errorMessage(error)}; time limit reached.`);
				throw new PublicReleaseVerificationError(lastFailure, attempts, durationMs);
			}
			const nextAttempt = !cutOff && remainingMs > retryDelayMs;
			const waitMs = nextAttempt ? retryDelayMs : remainingMs;
			console.error(`Public release verification attempt ${attempts} failed: ${errorMessage(error)}; waiting ${waitMs} ms ${nextAttempt ? "before the next attempt" : "for the time limit"}.`);
			await wait(waitMs);
		}
	}
}
