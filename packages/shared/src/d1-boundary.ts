import { D1OverloadError, d1OverloadKind } from "./d1-errors";

/**
 * Backoff for an overloaded D1 read. D1 already retries a read-only query up to
 * two times inside the binding, without a delay that spreads a burst. These
 * extra attempts wait a full-jitter exponential delay first, so a burst of
 * visits does not hit the queue again at the same moment. Three retries with a
 * 200 ms base and a 2 s cap add at most 1.4 s to one read.
 */
export const d1OverloadReadRetry = { retries: 3, baseMs: 200, capMs: 2_000 } as const;

export type D1OverloadRetryOptions = {
	/** Test hook. Production waits with `setTimeout`. The wait ends early when `signal` aborts. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	/** Test hook. Production uses `Math.random`. */
	random?: () => number;
	/**
	 * Ends a retry wait. After an abort the boundary sends no further attempt
	 * and throws the abort reason.
	 */
	signal?: AbortSignal;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

function abortReason(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Full-jitter delay before retry number `attempt` (0-based). */
export function d1OverloadRetryDelayMs(attempt: number, random: () => number = Math.random, policy: { baseMs: number; capMs: number } = d1OverloadReadRetry): number {
	return Math.floor(random() * Math.min(policy.capMs, policy.baseMs * 2 ** attempt));
}

/**
 * True when a statement cannot change the database, so a retry is always safe.
 * This reads Bickr's own SQL, not a provider message. A `WITH` statement counts
 * as a read only when no data-changing keyword appears anywhere in it; a
 * keyword inside a string literal makes it a write, which only skips a retry.
 */
export function isReadOnlySql(sql: string): boolean {
	const text = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
	if (/^SELECT\b/i.test(text)) return true;
	return /^WITH\b/i.test(text) && !/\b(?:INSERT|UPDATE|DELETE|REPLACE|UPSERT|CREATE|DROP|ALTER)\b/i.test(text);
}

function typedOverload(error: unknown, readOnly: boolean): unknown {
	if (error instanceof D1OverloadError) return error;
	const kind = d1OverloadKind(error);
	return kind ? new D1OverloadError(kind, error, { readOnly }) : error;
}

async function dispatch<T>(readOnly: boolean, run: () => Promise<T>, options: D1OverloadRetryOptions): Promise<T> {
	const sleep = options.sleep ?? defaultSleep;
	const random = options.random ?? Math.random;
	const signal = options.signal;
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			const typed = typedOverload(error, readOnly);
			// A write is never retried here: a `resource_window` refusal does not
			// prove that it did not commit. Callers that know a write is
			// idempotent retry it themselves (see `retryIdempotentD1Write`).
			if (!(typed instanceof D1OverloadError) || !readOnly || attempt >= d1OverloadReadRetry.retries) throw typed;
			if (signal?.aborted) throw abortReason(signal);
			await sleep(d1OverloadRetryDelayMs(attempt, random), signal);
			// Cancellation ends the wait, and no further attempt is sent. Each
			// attempt goes through the wrapped binding again, so a guard that
			// `guardRuntimeD1` placed below this boundary runs before it.
			if (signal?.aborted) throw abortReason(signal);
		}
	}
}

type BoundaryParts = { inner: D1Database; options: D1OverloadRetryOptions };
const boundaries = new WeakMap<object, BoundaryParts>();

/**
 * The raw binding and options under a binding that `withD1OverloadBoundary`
 * returned, or null for any other binding. A caller that adds a per-attempt
 * check (an authority guard) wraps `inner` with it and then applies the
 * boundary again, so that the check runs before every physical attempt,
 * retries included.
 */
export function d1OverloadBoundaryParts(db: object): BoundaryParts | null {
	return boundaries.get(db) ?? null;
}

/**
 * Wrap a D1 binding so that every overload leaves it as a typed
 * `D1OverloadError`, and an overloaded read is retried with backoff and
 * jitter. Apply it once where a Worker or Durable Object receives its env, so
 * every helper below sees the typed error.
 */
export function withD1OverloadBoundary(db: D1Database, options: D1OverloadRetryOptions = {}): D1Database {
	const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
	const readOnly = new WeakMap<D1PreparedStatement, boolean>();
	const wrap = (statement: D1PreparedStatement, read: boolean): D1PreparedStatement => {
		const wrapped = {
			bind: (...values: unknown[]) => wrap(statement.bind(...values), read),
			first: (column?: string) => dispatch(read, () => column === undefined ? statement.first() : statement.first(column), options),
			all: () => dispatch(read, () => statement.all(), options),
			run: () => dispatch(read, () => statement.run(), options),
			raw: (rawOptions?: { columnNames?: boolean }) => dispatch(read, () => statement.raw(rawOptions as { columnNames: true }), options),
		} as unknown as D1PreparedStatement;
		originals.set(wrapped, statement);
		readOnly.set(wrapped, read);
		return wrapped;
	};
	const boundary = {
		prepare: (query: string) => wrap(db.prepare(query), isReadOnlySql(query)),
		batch: (statements: D1PreparedStatement[]) => dispatch(
			statements.every((statement) => readOnly.get(statement) === true),
			// D1 accepts only its own prepared statements.
			() => db.batch(statements.map((statement) => originals.get(statement) ?? statement)),
			options,
		),
		exec: (query: string) => dispatch(false, () => db.exec(query), options),
		withSession: (constraint?: string) => db.withSession(constraint as D1SessionBookmark),
		dump: () => db.dump(),
	} as unknown as D1Database;
	boundaries.set(boundary, { inner: db, options });
	return boundary;
}

/**
 * Retry a write whose repeat has no further effect, while D1 is overloaded.
 * Only call it for a write that is idempotent: a conditional update that is
 * already true after the first commit, an `INSERT OR IGNORE` or upsert keyed by
 * a stable id, or a monotone `WHERE value < new` update. The caller states why
 * at the call site. It matches the typed error, so `run` must use a binding
 * behind `withD1OverloadBoundary`. `signal` ends the retries at the caller's
 * deadline.
 */
export async function retryIdempotentD1Write<T>(
	run: () => Promise<T>,
	signal: AbortSignal,
	options: D1OverloadRetryOptions & { retries?: number; baseMs?: number; capMs?: number } = {},
): Promise<T> {
	const sleep = options.sleep ?? defaultSleep;
	const random = options.random ?? Math.random;
	const retries = options.retries ?? 4;
	const policy = { baseMs: options.baseMs ?? 500, capMs: options.capMs ?? 4_000 };
	for (let attempt = 0; ; attempt += 1) {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof D1OverloadError) || attempt >= retries || signal.aborted) throw error;
			await sleep(d1OverloadRetryDelayMs(attempt, random, policy), signal);
			if (signal.aborted) throw error;
		}
	}
}
