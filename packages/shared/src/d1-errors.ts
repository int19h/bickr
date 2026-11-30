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

function errorMessages(error: unknown): string[] {
	if (!(error instanceof Error)) {
		return [];
	}
	const messages = [error.message];
	if (error.cause instanceof Error) {
		messages.push(error.cause.message);
	}
	return messages;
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
	// Cloudflare's documented D1_ERROR list above.
	return errorMessages(error).some((message) =>
		d1PreExecutionErrorMessages.some((fragment) => message.includes(fragment)),
	);
}

export function isD1KnownNonCommitError(error: unknown): boolean {
	return isD1RollbackError(error) || isD1PreExecutionError(error);
}
