import { performance } from "node:perf_hooks";
import { sha256 } from "./release-support.mjs";

const verificationTimeoutMs = 120_000;
const retryDelayMs = 5_000;
const minimumAttemptMs = 1_000;
const defaultWait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function entryAssets(html) {
	return [...new Set(Array.from(html.matchAll(/(?:src|href)\s*=\s*["'](\/assets\/[^"'?#]+)["']/g), (match) => match[1]))];
}

function hasReleaseMarker(html, commit) {
	const markers = html.match(/<meta\b[^>]*>/gi) ?? [];
	const content = new RegExp(`\\bcontent=["']${commit}["']`);
	return markers.some((tag) => /\bname=["']bickr-release["']/.test(tag) && content.test(tag));
}

function errorMessage(error, path) {
	const code = error?.cause?.code;
	return `${error instanceof Error ? error.message : String(error)}${code ? `, ${code}` : ""}${path ? ` (${path})` : ""}.`;
}

export class PublicReleaseVerificationError extends Error {
	constructor(failure, attempts, durationMs) {
		const message = attempts === 0
			? `Public release check did not start: ${failure.error.message}.`
			: `Public release check failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"} in ${(durationMs / 1000).toFixed(1)} seconds: ${errorMessage(failure.error, failure.path)}`;
		super(message, { cause: failure.error });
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
		requestState.path = path;
		requestState.deadlineLimited = remaining <= timeout;
		requestState.signal = AbortSignal.timeout(requestTimeout);
		return request(`${plan.origin}${path}`, {
			headers, cache: "no-store", signal: requestState.signal,
		});
	};
	const health = await get("/api/runtime/health", 40_000);
	if (!health.ok) throw new Error(`runtime health check returned HTTP ${health.status}`);
	if ((await health.json()).ok !== true) throw new Error("runtime health check did not report ok");
	const index = await get(`/?release=${plan.commit}`, 30_000);
	if (!index.ok) throw new Error(`entry page returned HTTP ${index.status}`);
	const html = await index.text();
	// Pages rewrites titles, metadata, and the test notice. A source marker and
	// immutable entry asset hashes survive those expected HTML transformations.
	if (!hasReleaseMarker(html, plan.commit)) throw new Error("entry page does not have the checked release marker");
	const published = new Set(entryAssets(html));
	if (paths.some((path) => !published.has(path))) throw new Error("entry page does not list the same entry assets as the checked build");
	for (const path of paths) {
		const asset = await get(path, 30_000);
		if (!asset.ok) throw new Error(`entry asset returned HTTP ${asset.status}`);
		if (sha256(Buffer.from(await asset.arrayBuffer())) !== checks.build[path.slice(1)]) {
			throw new Error("entry asset has different bytes than the checked build");
		}
	}
}

export async function verifyPublicRelease(plan, checks, localHtml, request = fetch, now = () => performance.now(), wait = defaultWait) {
	// Local build and check-record faults cannot become valid while public content propagates.
	const paths = entryAssets(localHtml);
	if (!paths.length) throw new PublicReleaseVerificationError({ error: new Error("the local build has no entry assets") }, 0, 0);
	if (!hasReleaseMarker(localHtml, plan.commit)) {
		throw new PublicReleaseVerificationError({ error: new Error("the local build has no release marker for the checked commit") }, 0, 0);
	}
	for (const path of paths) {
		if (typeof checks.build[path.slice(1)] !== "string") {
			throw new PublicReleaseVerificationError({ error: new Error(`the check record has no hash for local entry asset ${path}`) }, 0, 0);
		}
	}
	const startedAt = now();
	// Rounding elapsed time up rounds request time left down, so a timer cannot outlive the deadline.
	const elapsedTime = () => Math.max(0, Math.ceil(now() - startedAt));
	let attempts = 0;
	let lastFailure;
	for (;;) {
		attempts++;
		const requestState = { deadlineLimited: false };
		try {
			await checkPublicRelease(plan, checks, paths, () => Math.max(0, verificationTimeoutMs - elapsedTime()), request, requestState);
			// A complete pass proves that the release is live, even if it finishes just after the limit.
			return { attempts, durationMs: elapsedTime() };
		} catch (error) {
			const cutOff = requestState.deadlineLimited && error === requestState.signal?.reason && error?.name === "TimeoutError";
			lastFailure = cutOff && lastFailure ? lastFailure : { error, path: requestState.path };
			const durationMs = elapsedTime();
			const remainingMs = verificationTimeoutMs - durationMs;
			// An attempt with less time cannot finish, and the retry timer can wake a little late.
			if (cutOff || remainingMs <= retryDelayMs + minimumAttemptMs) {
				console.error(`Attempt ${attempts} failed: ${errorMessage(error, requestState.path)} No time is left for another attempt.`);
				throw new PublicReleaseVerificationError(lastFailure, attempts, durationMs);
			}
			console.error(`Attempt ${attempts} failed: ${errorMessage(error, requestState.path)} Next attempt in 5 seconds.`);
			await wait(retryDelayMs);
		}
	}
}
