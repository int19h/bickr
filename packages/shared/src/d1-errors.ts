import {
	botServiceIssueOutcome,
	extractPublicBotServiceIssue,
	type BotServiceIssue,
} from "./bot-service-issues";

const d1UniqueConstraintPattern = /\bUNIQUE constraint failed:/i;
const d1RollbackErrorPattern = /\b(?:SQLITE_[A-Z_]+|(?:UNIQUE|FOREIGN KEY|NOT NULL|CHECK|PRIMARY KEY) constraint failed)\b/i;

/**
 * Documented Cloudflare D1 errors that guarantee a statement or batch did not
 * reach execution (and therefore did not commit any write).
 *
 * Source: https://developers.cloudflare.com/d1/observability/debug-d1/#list-of-d1_errors
 * Reviewed: 2026-11-29 (page dateModified: 2026-11-20).
 *
 * Documented errors that can happen mid-execution or after commit — including
 * "D1 DB reset because its code was updated.", "Network connection lost.",
 * "Replica disconnected from primary.", "Internal error in D1 DB storage caused
 * object to be reset.", "Can't read from request stream because client
 * disconnected.", "D1 DB storage operation exceeded timeout which caused object
 * to be reset.", "D1 DB's isolate exceeded its memory limit and was reset.",
 * "D1 DB exceeded its CPU time limit and was reset.", "D1 query result
 * exceeded the maximum response size limit of 50 MB", and "D1 DB is overloaded.
 * Too many resources consumed within a 10 second window" — are intentionally
 * absent so callers classify them as unknown outcomes. For the ten-second
 * resource-window overload error, Cloudflare describes a database rate limit
 * without documenting whether the request stopped before commit, and D1 also
 * counts result serialization against runtime limits.
 */
export const d1PreExecutionErrorMessages = [
	"No SQL statements detected.",
	"Your account has exceeded D1's maximum account storage limit",
	"Exceeded maximum DB size.",
	"Your account has exceeded D1's free tier daily row read limit.",
	"Your account has exceeded D1's free tier daily row write limit.",
	"Internal error while starting up D1 DB storage caused object to be reset.",
	"Cannot resolve D1 DB due to transient issue on remote node.",
	"D1 DB is overloaded. Requests queued for too long.",
	"D1 DB is overloaded. Too many requests queued.",
] as const;

export const d1OverloadErrorMessages = [
	"D1 DB is overloaded. Too many resources consumed within a 10 second window",
	"D1 DB is overloaded. Requests queued for too long",
	"D1 DB is overloaded. Too many requests queued",
] as const;

export const serviceBusyMessage = "Bickr is busy. Try again in a few seconds.";
export const serviceBusyUnknownOutcomeMessage = "Bickr is busy. Reload the page in a few seconds to see the current state.";
export const serviceBusyRetryAfterSeconds = 10;

export type ServiceBusyCode = "service_busy" | "service_busy_unknown_outcome";

/**
 * Typed overload error used to carry D1 overload availability failures across
 * internal service boundaries without losing the overload classification.
 * Callers still apply the outer operation's declared `pureRead` policy when
 * presenting the final HTTP or MCP response.
 */
export class ServiceBusyError extends Error {
	readonly code: ServiceBusyCode;

	constructor(code: ServiceBusyCode = "service_busy_unknown_outcome", message?: string, options?: ErrorOptions) {
		super(message ?? (code === "service_busy" ? serviceBusyMessage : serviceBusyUnknownOutcomeMessage), options);
		this.name = "ServiceBusyError";
		this.code = code;
	}
}

export function isServiceBusyCode(value: unknown): value is ServiceBusyCode {
	return value === "service_busy" || value === "service_busy_unknown_outcome";
}

export const maxServiceBusyInspectionBytes = 64 * 1024;
export const serviceBusyInspectionTimeoutMs = 250;

export type ServiceFailurePrecedence =
	| {
		kind: "declared_issue";
		outcome: "committed" | "refused" | "not_started";
		issue: BotServiceIssue;
		code: string;
		message: string;
	}
	| {
		kind: "overload";
		code: ServiceBusyCode;
		message: string;
	}
	| {
		kind: "other";
		code: string | null;
		message: string | null;
		issue: BotServiceIssue | null;
	};

function defaultCodeForDeclaredIssue(
	issue: BotServiceIssue,
	outcome: "committed" | "refused" | "not_started",
	status: number | null,
): string {
	if (issue.key === "issue.service.maintenanceEnabled" || issue.key === "issue.service.maintenanceUnavailable") {
		return "maintenance";
	}
	if (outcome === "committed") {
		return "server_error";
	}
	if (status === 404 || issue.key.endsWith("Missing")) return "not_found";
	if (status === 403) return "forbidden";
	if (status === 401) return "unauthorized";
	if (status === 409) return "conflict";
	if (status === 429) return "rate_limited";
	if (status !== null && status >= 400 && status < 500) return "bad_request";
	return "server_error";
}

/**
 * Single outcome-precedence classifier shared across every forwarding boundary
 * (agent-runtime Worker, forum-coordinator Worker, test service proxy), the
 * internal service response decoder, and MCP:
 * 1. A declared `BotServiceIssue` with a definite outcome (`committed`,
 *    `refused`, or `not_started`) always decides first, keeping its declared
 *    parameters projected by name and a non-busy error code.
 * 2. Generic overload handling (`isOverloadError` or `service_busy*` code)
 *    applies only when the service gave no definite outcome.
 * 3. Any other failure falls through to boundary-specific status/error mapping.
 */
export function classifyServiceFailurePrecedence(
	raw: unknown,
	options: { status?: number | null; fallbackMessage?: string } = {},
): ServiceFailurePrecedence {
	const record = raw && typeof raw === "object" && !Array.isArray(raw)
		? raw as Record<string, unknown>
		: null;
	const rawCode =
		typeof record?.code === "string" && record.code && raw instanceof Error
			? record.code
			: typeof record?.error === "string" && record.error
				? record.error
				: null;
	const rawMessage =
		raw instanceof Error
			? raw.message || null
			: typeof record?.message === "string" && record.message
				? record.message
				: null;
	const status = options.status ?? null;
	const issue = extractPublicBotServiceIssue(raw);
	if (issue) {
		const outcome = botServiceIssueOutcome(issue);
		if (outcome === "committed" || outcome === "refused" || outcome === "not_started") {
			const code = rawCode && !isServiceBusyCode(rawCode)
				? rawCode
				: defaultCodeForDeclaredIssue(issue, outcome, status);
			const message = rawMessage ?? options.fallbackMessage ?? "Request failed.";
			return { kind: "declared_issue", outcome, issue, code, message };
		}
	}
	if (isOverloadError(raw) || isServiceBusyCode(rawCode)) {
		const code: ServiceBusyCode = isServiceBusyCode(rawCode) ? rawCode : "service_busy_unknown_outcome";
		const message = rawMessage ?? options.fallbackMessage ?? (code === "service_busy" ? serviceBusyMessage : serviceBusyUnknownOutcomeMessage);
		return { kind: "overload", code, message };
	}
	return { kind: "other", code: rawCode, message: rawMessage, issue };
}

function isJsonContentType(contentType: string | null): boolean {
	if (!contentType) {
		return false;
	}
	return /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(contentType.trim());
}

async function readBoundedJsonRecord(
	response: Response,
	maxBytes: number,
	timeoutMs: number,
): Promise<Record<string, unknown> | null> {
	const contentLengthHeader = response.headers.get("content-length");
	if (contentLengthHeader !== null) {
		const declaredBytes = Number(contentLengthHeader);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			return null;
		}
	}
	const clone = response.clone();
	const stream = clone.body;
	if (!stream) {
		return null;
	}
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timedOut = false;
	const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			resolve({ timedOut: true });
		}, timeoutMs);
	});
	try {
		while (true) {
			const step = await Promise.race([
				reader.read().then((result) => ({ timedOut: false as const, result })),
				timeoutPromise,
			]);
			if (step.timedOut || timedOut) {
				void reader.cancel().catch(() => undefined);
				return null;
			}
			const { done, value } = step.result;
			if (done) {
				break;
			}
			if (value && value.byteLength > 0) {
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					void reader.cancel().catch(() => undefined);
					return null;
				}
				chunks.push(value);
			}
		}
	} catch {
		void reader.cancel().catch(() => undefined);
		return null;
	} finally {
		if (timer !== null) {
			clearTimeout(timer);
		}
		reader.releaseLock();
	}
	if (totalBytes === 0) {
		return null;
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		const parsed = JSON.parse(new TextDecoder().decode(combined)) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown>
			: null;
	} catch {
		return null;
	}
}

/**
 * Enforce the forwarding boundary's outcome precedence and declared `pureRead`
 * overload policy on a completed downstream `Response`:
 * - Non-503 responses (including 101 WebSocket upgrades) and non-JSON 503s
 *   return immediately without reading the body.
 * - JSON 503 bodies are inspected with a strict byte limit and time limit; if
 *   reading exceeds either bound or fails to parse as a JSON object, the
 *   original response is forwarded untouched.
 * - A declared `BotServiceIssue` decides first and survives (with its declared
 *   fields projected and non-busy error code), while maintenance responses stay
 *   separate and keep their `Retry-After` header.
 * - Only a generic overload without a definite outcome is rewritten through
 *   `makeBusyResponse` according to the outer route's declared `pureRead` policy.
 */
export async function enforceForwardedServiceBusyPolicy(
	response: Response,
	options: {
		pureRead: boolean;
		makeBusyResponse: (error: ServiceBusyError, pureRead: boolean) => Response;
		maxBytes?: number;
		timeoutMs?: number;
	},
): Promise<Response> {
	if (response.status !== 503 || !isJsonContentType(response.headers.get("content-type"))) {
		return response;
	}
	const record = await readBoundedJsonRecord(
		response,
		options.maxBytes ?? maxServiceBusyInspectionBytes,
		options.timeoutMs ?? serviceBusyInspectionTimeoutMs,
	);
	if (!record) {
		return response;
	}
	const precedence = classifyServiceFailurePrecedence(record, { status: 503 });
	if (precedence.kind === "declared_issue") {
		if (record.error === "maintenance" && precedence.code === "maintenance") {
			return response;
		}
		const headers = new Headers({
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
		});
		const retryAfter = response.headers.get("retry-after");
		if (precedence.code === "maintenance" && retryAfter !== null) {
			headers.set("retry-after", retryAfter);
		}
		return new Response(JSON.stringify({
			ok: false,
			error: precedence.code,
			message: precedence.message,
			details: { botIssue: precedence.issue },
		}), { status: 503, headers });
	}
	if (precedence.kind === "overload") {
		return options.makeBusyResponse(new ServiceBusyError(precedence.code, precedence.message), options.pureRead);
	}
	return response;
}

function errorChain(error: unknown): Error[] {
	const chain: Error[] = [];
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		seen.add(current);
		chain.push(current);
		current = current.cause;
	}
	return chain;
}

function errorMessages(error: unknown): string[] {
	return errorChain(error).map((entry) => entry.message);
}

export function isD1UniqueConstraintError(error: unknown): boolean {
	// D1 exposes SQLite constraint failures only through the third-party error
	// message boundary. Keep that text matching centralized here.
	return errorMessages(error).some((message) => d1UniqueConstraintPattern.test(message));
}

export function isD1RollbackError(error: unknown): boolean {
	// D1 exposes SQLite batch rollbacks only through the third-party error text
	// boundary. Transport, network, timeout, and abort errors do not match and
	// stay unknown outcomes.
	return errorMessages(error).some((message) => d1RollbackErrorPattern.test(message));
}

export function isD1PreExecutionError(error: unknown): boolean {
	// Keep D1 pre-execution refusal matching centralized in one table tied to
	// Cloudflare's documented D1_ERROR list above. Allow an optional trailing
	// period on the queue-overload messages while keeping the 10-second
	// resource-window overload as an unknown outcome.
	return errorMessages(error).some((message) =>
		d1PreExecutionErrorMessages.some((fragment) => {
			const normalized = fragment.endsWith(".") ? fragment.slice(0, -1) : fragment;
			return message.includes(fragment) || message.includes(normalized);
		}),
	);
}

export function isD1OverloadError(error: unknown): boolean {
	// Classify all three documented Cloudflare D1 overload messages, with and
	// without a final period, across the error cause chain. Write-outcome safety
	// remains separate from availability: callers decide retry advice based on
	// whether the whole route or tool is a pure read.
	return errorMessages(error).some((message) =>
		d1OverloadErrorMessages.some((fragment) => message.includes(fragment)),
	);
}

/**
 * True when an error (or any wrapped cause) represents a D1 overload either
 * directly from D1 or propagated across an internal service boundary via
 * `ServiceBusyError`.
 */
export function isOverloadError(error: unknown): boolean {
	return isD1OverloadError(error) || errorChain(error).some((entry) => entry instanceof ServiceBusyError);
}

export function isD1KnownNonCommitError(error: unknown): boolean {
	return isD1RollbackError(error) || isD1PreExecutionError(error);
}
