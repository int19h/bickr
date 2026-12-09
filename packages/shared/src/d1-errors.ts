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
 * The two queue overloads ("Requests queued for too long" and "Too many
 * requests queued") are also pre-execution. They are not in this table:
 * `d1OverloadKind` is the one place that reads overload text, and
 * `isD1PreExecutionError` asks it for the kind.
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
export const internalServiceOverloadHeader = "x-bickr-internal-overload";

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

type BoundedJsonReadResult =
	| { kind: "parsed"; record: Record<string, unknown> }
	| { kind: "bounded_overflow_or_timeout" }
	| { kind: "unreadable_json" };

function stripInternalOverloadHeader(response: Response): Response {
	if (!response.headers.has(internalServiceOverloadHeader)) {
		return response;
	}
	const headers = new Headers(response.headers);
	headers.delete(internalServiceOverloadHeader);
	const webSocket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
	if (webSocket) {
		return new Response(null, {
			status: response.status,
			statusText: response.statusText,
			headers,
			webSocket,
		} as ResponseInit);
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

async function readBoundedJsonRecord(
	response: Response,
	maxBytes: number,
	timeoutMs: number,
): Promise<BoundedJsonReadResult> {
	const contentLengthHeader = response.headers.get("content-length");
	if (contentLengthHeader !== null) {
		const declaredBytes = Number(contentLengthHeader);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			return { kind: "bounded_overflow_or_timeout" };
		}
	}
	const clone = response.clone();
	const stream = clone.body;
	if (!stream) {
		return { kind: "unreadable_json" };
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
				return { kind: "bounded_overflow_or_timeout" };
			}
			const { done, value } = step.result;
			if (done) {
				break;
			}
			if (value && value.byteLength > 0) {
				totalBytes += value.byteLength;
				if (totalBytes > maxBytes) {
					void reader.cancel().catch(() => undefined);
					return { kind: "bounded_overflow_or_timeout" };
				}
				chunks.push(value);
			}
		}
	} catch {
		void reader.cancel().catch(() => undefined);
		return { kind: "unreadable_json" };
	} finally {
		if (timer !== null) {
			clearTimeout(timer);
		}
		reader.releaseLock();
	}
	if (totalBytes === 0) {
		return { kind: "unreadable_json" };
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		const parsed = JSON.parse(new TextDecoder().decode(combined)) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { kind: "parsed", record: parsed as Record<string, unknown> };
		}
		return { kind: "unreadable_json" };
	} catch {
		return { kind: "unreadable_json" };
	}
}

/**
 * Enforce the forwarding boundary's outcome precedence and declared `pureRead`
 * overload policy on a completed downstream `Response`:
 * - Non-503 responses (including 101 WebSocket upgrades) return immediately
 *   without reading the body, stripping any `x-bickr-internal-overload` header.
 * - Non-JSON 503 responses marked with `x-bickr-internal-overload: 1` apply
 *   the outer operation's generic overload policy without exposing the body;
 *   unmarked non-JSON 503 streams pass through immediately with any reserved
 *   `x-bickr-internal-overload` header removed.
 * - JSON 503 bodies are inspected with strict byte (64 KiB) and time (250 ms)
 *   limits. When the body cannot be read within those limits (slow, large, or
 *   unreadable JSON), only responses marked `x-bickr-internal-overload: 1`
 *   (which producers emit solely for generic overloads without a definite
 *   outcome or maintenance refusal) receive the outer operation's generic
 *   overload policy; unmarked responses pass through unchanged with status,
 *   headers, and body intact (minus any reserved internal header).
 * - Within bounds, a declared `BotServiceIssue` decides first and survives
 *   (with its declared fields projected and non-busy error code), while
 *   maintenance responses stay separate and keep their `Retry-After` header.
 * - Ordinary non-overload JSON 503 responses (no overload code, no overload
 *   marker header) pass through untouched (minus any reserved internal header).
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
	if (response.status !== 503) {
		return stripInternalOverloadHeader(response);
	}
	const markedOverload = response.headers.get(internalServiceOverloadHeader) === "1";
	if (!isJsonContentType(response.headers.get("content-type"))) {
		if (markedOverload) {
			void response.body?.cancel().catch(() => undefined);
			return stripInternalOverloadHeader(options.makeBusyResponse(new ServiceBusyError(), options.pureRead));
		}
		return stripInternalOverloadHeader(response);
	}
	const read = await readBoundedJsonRecord(
		response,
		options.maxBytes ?? maxServiceBusyInspectionBytes,
		options.timeoutMs ?? serviceBusyInspectionTimeoutMs,
	);
	if (read.kind !== "parsed") {
		if (markedOverload) {
			void response.body?.cancel().catch(() => undefined);
			return stripInternalOverloadHeader(options.makeBusyResponse(new ServiceBusyError(), options.pureRead));
		}
		return stripInternalOverloadHeader(response);
	}
	const record = read.record;
	const precedence = classifyServiceFailurePrecedence(record, { status: 503 });
	if (precedence.kind === "declared_issue") {
		if (record.error === "maintenance" && precedence.code === "maintenance") {
			return stripInternalOverloadHeader(response);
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
	if (precedence.kind === "overload" || markedOverload) {
		void response.body?.cancel().catch(() => undefined);
		const busyError = precedence.kind === "overload"
			? new ServiceBusyError(precedence.code, precedence.message)
			: new ServiceBusyError();
		return stripInternalOverloadHeader(options.makeBusyResponse(busyError, options.pureRead));
	}
	return stripInternalOverloadHeader(response);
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
	// The two queue overloads are refused before execution. The 10-second
	// resource-window overload is not documented as pre-execution, so a write
	// that fails with it keeps an unknown outcome. The overload kind comes from
	// the typed `D1OverloadError` that the binding boundary attaches, or from
	// `d1OverloadKind`'s text fallback for an unwrapped binding.
	const overload = d1OverloadKind(error);
	if (overload === "queue_timeout" || overload === "queue_full") return true;
	// The remaining pre-execution refusals have only text at the D1 boundary.
	// Allow an optional trailing period on each documented message.
	return errorMessages(error).some((message) =>
		d1PreExecutionErrorMessages.some((fragment) => {
			const normalized = fragment.endsWith(".") ? fragment.slice(0, -1) : fragment;
			return message.includes(fragment) || message.includes(normalized);
		}),
	);
}

/**
 * Which documented D1 overload a failure is. `queue_timeout` and `queue_full`
 * are refused before execution. `resource_window` is a rate limit that D1 does
 * not document as pre-execution, so a write that fails with it has an unknown
 * outcome.
 */
export type D1OverloadKind = "queue_timeout" | "queue_full" | "resource_window";

/**
 * A D1 overload that the binding boundary (`withD1OverloadBoundary`) recognized.
 * The rest of the code matches on this class, never on the D1 text. The message
 * stays the original D1 message so that logs keep the provider's own words.
 */
export class D1OverloadError extends Error {
	readonly kind: D1OverloadKind;
	/**
	 * True when the refused call was a read (every statement read-only), so it
	 * changed nothing whatever its kind. The binding boundary knows this from
	 * Bickr's own SQL. False means a write, or a caller that did not say.
	 */
	readonly readOnly: boolean;

	constructor(kind: D1OverloadKind, cause: unknown, options: { readOnly?: boolean } = {}) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "D1OverloadError";
		this.kind = kind;
		this.readOnly = options.readOnly === true;
	}
}

/**
 * True when storage refused a read for overload: a refused D1 read, or an
 * internal service that answered `service_busy` (its pure-read refusal). A
 * refused write is not a read refusal, even when it changed nothing, so a
 * caller can tell a failed read from a failed recovery or claim write.
 */
export function isRefusedRead(error: unknown): boolean {
	return errorChain(error).some((entry) =>
		(entry instanceof D1OverloadError && entry.readOnly)
		|| (entry instanceof ServiceBusyError && entry.code === "service_busy"));
}

/**
 * True when Bickr's storage refused the work for overload and nothing changed:
 * a refused read, a queue refusal before execution, or an internal service
 * that answered `service_busy` (its pure-read refusal). The cause of a
 * possibly committed write (`resource_window` on a write, or
 * `service_busy_unknown_outcome`) is not a refusal.
 */
export function isRefusedOverload(error: unknown): boolean {
	return errorChain(error).some((entry) =>
		(entry instanceof D1OverloadError && (entry.readOnly || entry.kind !== "resource_window"))
		|| (entry instanceof ServiceBusyError && entry.code === "service_busy"));
}

/**
 * The single place that reads D1 overload text. The D1 binding reports an
 * overload only as an `Error` whose message holds one of the documented
 * strings: it has no error code, status, or subclass. So text is the only
 * signal. Each documented message is matched with or without its final period,
 * across the cause chain.
 */
export function d1OverloadKind(error: unknown): D1OverloadKind | null {
	for (const entry of errorChain(error)) {
		if (entry instanceof D1OverloadError) return entry.kind;
		const message = entry.message;
		if (message.includes(d1OverloadErrorMessages[0])) return "resource_window";
		if (message.includes(d1OverloadErrorMessages[1])) return "queue_timeout";
		if (message.includes(d1OverloadErrorMessages[2])) return "queue_full";
	}
	return null;
}

/**
 * True for a D1 overload. Code behind `withD1OverloadBoundary` gets a typed
 * `D1OverloadError`. Pages Functions do not wrap their binding yet, so their
 * errors still reach the text classifier through this function.
 */
export function isD1OverloadError(error: unknown): boolean {
	return d1OverloadKind(error) !== null;
}

/**
 * True when the error chain holds a typed overload: a `D1OverloadError` from the
 * binding boundary, or a `ServiceBusyError` from an internal service. Code that
 * runs behind `withD1OverloadBoundary` uses this and never reads D1 text.
 */
export function isTypedOverloadError(error: unknown): boolean {
	return errorChain(error).some((entry) => entry instanceof D1OverloadError || entry instanceof ServiceBusyError);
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
