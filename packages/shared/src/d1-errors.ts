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

/**
 * Inspect a completed downstream HTTP 503 response for a typed service-busy
 * error code (`service_busy` or `service_busy_unknown_outcome`). Outer Worker
 * boundaries use this to re-apply their own declared `pureRead` overload policy
 * and strip any undeclared inner body fields before returning the response.
 * Non-503 responses (including 101 WebSocket upgrades) are never inspected.
 */
export async function inspectServiceBusyResponse(response: Response): Promise<ServiceBusyError | null> {
	if (response.status !== 503) {
		return null;
	}
	const body = await response.clone().json().catch(() => null);
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return null;
	}
	const record = body as Record<string, unknown>;
	if (!isServiceBusyCode(record.error)) {
		return null;
	}
	const message = typeof record.message === "string" && record.message ? record.message : serviceBusyMessage;
	return new ServiceBusyError(record.error, message);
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
