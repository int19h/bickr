const d1UniqueConstraintPattern = /\bUNIQUE constraint failed:/i;
const d1RollbackErrorPattern = /\b(?:SQLITE_[A-Z_]+|(?:UNIQUE|FOREIGN KEY|NOT NULL|CHECK|PRIMARY KEY) constraint failed)\b/i;

export function isD1UniqueConstraintError(error: unknown): boolean {
	if (!(error instanceof Error)) {
		return false;
	}

	// D1 exposes SQLite constraint failures only through the third-party error
	// message boundary. Keep that text matching centralized here.
	return d1UniqueConstraintPattern.test(error.message);
}

export function isD1RollbackError(error: unknown): boolean {
	if (!error || typeof error !== "object") {
		return false;
	}
	// node:sqlite attaches ERR_SQLITE_ERROR for statement/transaction errors.
	if ((error as { code?: unknown }).code === "ERR_SQLITE_ERROR") {
		return true;
	}
	if (!(error instanceof Error)) {
		return false;
	}
	// D1 exposes SQLite batch rollbacks only through the third-party error text
	// boundary. Transport, network, timeout, and abort errors do not match and
	// stay unknown outcomes.
	return d1RollbackErrorPattern.test(error.message);
}
